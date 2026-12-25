// The Zstandard encoder (RFC 8878): blocks of at most 128 KB, each parsed into
// sequences of literals and a copy (zstd_block.h writes them). From level 16
// on the parse is the cheapest by what the block's symbols cost, or the lazy
// one where that comes out smaller after all.

#include "compress/input_window.h"
#include "compress/tree_finder.h"
#include "compress/xxh64.h"
#include "compress/zstd.h"
#include "compress/zstd_block.h"

namespace brokit::compress {

namespace {

using namespace zstd;

struct Level {
    uint32_t windowBits, hashBits, depth, lazy;
    bool divide;              // blocks where the statistics change
    uint32_t passes, nice;    // over the cheapest path; 0 for none
};
constexpr Level kLevels[] = {   // from level 1
    {19, 15, 1, 0, false, 0, 0},    {20, 16, 2, 0, false, 0, 0},    {21, 16, 4, 0, false, 0, 0},
    {21, 16, 8, 1, false, 0, 0},    {21, 17, 12, 1, false, 0, 0},   {21, 17, 16, 2, false, 0, 0},
    {21, 17, 24, 2, false, 0, 0},   {21, 17, 32, 2, false, 0, 0},   {22, 17, 48, 2, false, 0, 0},
    {22, 17, 64, 2, true, 0, 0},    {22, 17, 96, 2, true, 0, 0},    {22, 17, 128, 3, true, 0, 0},
    {22, 18, 160, 3, true, 0, 0},   {22, 18, 192, 3, true, 0, 0},   {22, 18, 256, 3, true, 0, 0},
    {22, 18, 32, 3, true, 1, 64},   {23, 18, 48, 3, true, 1, 96},   {23, 18, 64, 3, true, 2, 128},
    {23, 19, 128, 4, true, 2, 256}, {25, 19, 192, 4, true, 3, 384}, {26, 20, 256, 4, true, 3, 512},
    {27, 20, 512, 4, true, 4, 999},
};

void putBytes(std::vector<uint8_t>& out, uint64_t v, size_t n) {
    for (size_t k = 0; k < n; ++k) out.push_back(uint8_t(v >> (8 * k)));
}

class Encoder final : public Stream {
public:
    explicit Encoder(const EncoderOptions& o)
        : level_(kLevels[o.level == EncoderOptions::kDefaultLevel ? 2 : std::clamp(o.level, 1, 22) - 1]),
          dictionaryBytes_(o.dictionary), contentSize_(o.contentSize), checksum_(o.checksum) {
        windowBits_ = o.windowBits ? uint32_t(std::clamp(o.windowBits, 10, 27)) : level_.windowBits;
        if (!o.windowBits && contentSize_ < uint64_t{1} << 32) {
            const uint64_t all = std::max<uint64_t>(contentSize_, dictionaryBytes_.size());
            while (windowBits_ > 10 && all <= uint64_t{1} << (windowBits_ - 1)) --windowBits_;
        }
        ZstdDictionary d;
        if (!readZstdDictionary(dictionaryBytes_, d)) {
            fail("the Zstandard dictionary is damaged");
            return;
        }
        carried_ = Carried(d);
        dictionaryId_ = d.id;
        dictionarySize_ = std::min(d.content.size(), size_t{1} << windowBits_);
        const uint32_t bits = windowBits_ + (dictionarySize_ ? 1 : 0);
        window_.setup(bits, std::min(kMaxBlock, size_t{1} << windowBits_));
        window_.preset(d.content.last(dictionarySize_));
        const uint32_t hashBits = std::min(level_.hashBits, bits + 1);
        if (level_.passes) {
            tree_.setup(bits, hashBits);
        } else {
            finder_.setup(bits, hashBits, 4);
        }
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        for (;;) {
            if (!pending_.drain(out)) return Status::OutputFull;
            if (over_) return Status::End;
            if (!in.empty() && !window_.full()) {
                if (const uint32_t drop = window_.take(in)) {
                    level_.passes ? tree_.slide(drop) : finder_.slide(drop);
                    slid_ = true;
                }
            }
            const bool last = op == Op::Finish && in.empty();
            if (!last && !window_.full() && (op == Op::Process || !window_.waiting())) return Status::Ok;
            if (!begun_) begin(last);
            total_ += window_.waiting();
            if (total_ > contentSize_ || (last && contentSize_ != UINT64_MAX && total_ != contentSize_)) {
                return fail("the content is not as long as was said");
            }
            encodeBlock(last);
            if (last) {
                if (checksum_) putBytes(pending_.bytes, hash_.value(), 4);
                over_ = true;
            }
        }
    }

private:
    void begin(bool whole) {
        begun_ = true;
        if (whole && contentSize_ == UINT64_MAX) contentSize_ = window_.waiting();
        const bool known = contentSize_ != UINT64_MAX;
        const bool single = known && contentSize_ <= uint64_t{1} << windowBits_;
        const uint32_t sizeFlag = !known ? 0 : contentSize_ < 256 ? 0 : contentSize_ < 65792 ? 1 : contentSize_ >> 32 ? 3 : 2;
        // (A size of one byte can be given only where the window is not.)
        std::vector<uint8_t>& out = pending_.bytes;
        putBytes(out, kMagic, 4);
        out.push_back(uint8_t(sizeFlag << 6 | (single ? 32 : 0) | (checksum_ ? 4 : 0) | (dictionaryId_ ? 3 : 0)));
        if (!single) out.push_back(uint8_t((windowBits_ - 10) << 3));
        if (dictionaryId_) putBytes(out, dictionaryId_, 4);
        if (sizeFlag) {
            putBytes(out, contentSize_ - (sizeFlag == 1 ? 256 : 0), size_t{1} << sizeFlag);
        } else if (single) {
            putBytes(out, contentSize_, 1);
        }
    }

    void encodeBlock(bool last) {
        const uint8_t* data = window_.data();
        const uint32_t from = uint32_t(window_.start()), end = uint32_t(window_.end()), size = end - from;
        if (checksum_) hash_.add(data + from, size);
        const auto put = [&](std::vector<uint8_t>& out, std::span<const Sequence> sequences, Carried& carried) {
            (level_.divide ? putBlocks : putBlock)(out, data + from, size, sequences, last, carried);
        };
        if (!level_.passes) {
            const std::vector<Sequence> sequences = lazy(data, from, end);
            put(pending_.bytes, sequences, carried_);
            window_.encoded();
            return;
        }

        search(data, from, end);
        const Path path{data, from, end, window(end), level_.nice, carried_.recent};
        std::vector<Sequence> sequences = lazy(data, from, end);
        std::vector<uint8_t> best, trial;
        Carried bestAfter = carried_;
        put(best, sequences, bestAfter);
        for (uint32_t pass = 0; pass < level_.passes && !sequences.empty(); ++pass) {
            const Prices prices(data + from, size, sequences, path.recent);
            sequences = cheapestSequences(path, first_, found_, prices);
            trial.clear();
            Carried after = carried_;
            put(trial, sequences, after);
            const size_t was = best.size();
            if (trial.size() < was) {
                best.swap(trial);
                bestAfter = std::move(after);
            }
            if (pass && best.size() > was - was / 1024) break;   // it has settled
        }
        pending_.bytes.insert(pending_.bytes.end(), best.begin(), best.end());
        carried_ = std::move(bestAfter);
        window_.encoded();
    }

    // How far back a distance may go: while the frame is no longer than the
    // window, over all of the dictionary.
    uint32_t window(uint32_t end) const {
        const size_t w = size_t{1} << windowBits_;
        return !slid_ && end - dictionarySize_ <= w ? UINT32_MAX : uint32_t(w);
    }

    // The matches at each place of the block.
    void search(const uint8_t* data, uint32_t from, uint32_t end) {
        const uint32_t size = end - from, far = window(end);
        first_.assign(size_t{size} + 1, 0);
        found_.clear();
        uint32_t until = 0, distance = 0;   // inside a match that is long enough, its rest stands for all
        for (uint32_t k = 0; k < size; ++k) {
            first_[k] = uint32_t(found_.size());
            if (k < until) {
                if (until - k >= 4) found_.push_back({until - k, distance});
                continue;
            }
            tree_.find(data, from + k, end, std::min(far, from + k), level_.depth, level_.nice, found_);
            if (found_.size() > first_[k] && found_.back().length >= level_.nice) {
                until = k + found_.back().length;
                distance = found_.back().distance;
            }
        }
        first_[size] = uint32_t(found_.size());
        from_ = from;
    }

    struct Copy {
        uint32_t length = 0, distance = 0;
        int score = 0;
    };

    Copy longest(const uint8_t* data, uint32_t pos, uint32_t end, const Recent& recent) {
        Copy best;
        const uint32_t most = end - pos, far = std::min(window(end), pos);
        for (const uint32_t d : recent) {
            if (d == 0 || d > far) continue;
            const uint32_t n = sameBytes(data + pos - d, data + pos, most);
            const int s = 135 * int(n);
            if (n >= 3 && s > best.score) best = {n, d, s};
        }
        const auto match = [&](uint32_t n, uint32_t d) {
            const int s = 135 * int(n) - 30 * int(log2Floor(d) + 1);
            if (s > best.score) best = {n, d, s};
            return true;
        };
        if (level_.passes) {
            for (size_t m = first_[pos - from_]; m < first_[pos - from_ + 1]; ++m) match(found_[m].length, found_[m].distance);
        } else {
            finder_.each(data, pos, end, most, far, level_.depth, 0, match);
        }
        return best;
    }

    std::vector<Sequence> lazy(const uint8_t* data, uint32_t from, uint32_t end) {
        std::vector<Sequence> out;
        Recent recent = carried_.recent;
        uint32_t since = from, pos = from;
        while (pos < end) {
            Copy c = longest(data, pos, end, recent);
            if (c.score <= 100) {
                pos += 1 + (level_.depth <= 16 ? std::min((pos - since) >> 8, 16u) : 0);
                continue;
            }
            for (uint32_t k = 0; k < level_.lazy && pos + 1 < end; ++k) {
                const Copy later = longest(data, pos + 1, end, recent);
                if (later.score < c.score + 150) break;
                c = later;
                ++pos;
            }
            const uint32_t run = pos - since;
            out.push_back({run, c.length, c.distance});
            offsetValue(recent, c.distance, run == 0);
            pos += c.length;
            since = pos;
            if (level_.depth < 4 && c.length > 16) finder_.skip(pos - 4);
        }
        return out;
    }

    Level level_;
    std::vector<uint8_t> dictionaryBytes_;
    uint64_t contentSize_, total_ = 0;
    bool checksum_, begun_ = false, over_ = false, slid_ = false;
    uint32_t windowBits_ = 0, dictionaryId_ = 0;
    size_t dictionarySize_ = 0;
    Carried carried_;
    InputWindow window_;
    MatchFinder finder_;
    TreeFinder tree_;              // at the levels with passes
    std::vector<uint32_t> first_;  // found_[first_[k], first_[k + 1]) are at from_ + k
    std::vector<Match> found_;
    uint32_t from_ = 0;
    Xxh64 hash_;
    Pending pending_;
};

}  // namespace

std::unique_ptr<Stream> makeZstdEncoder(const EncoderOptions& options) { return std::make_unique<Encoder>(options); }

}  // namespace brokit::compress
