// The Brotli encoder: finds the copies in each block of input, greedily at the
// lower levels, and hands them to MetaBlock. Levels 10 and 11 take what level 9
// would make of the block and what its symbols then cost, look for the cheapest
// way through the block at those costs, and go on from what that costs; the
// smallest of all these is written, so that they are never worse than level 9.

#include "compress/brotli.h"
#include "compress/brotli_metablock.h"
#include "compress/brotli_path.h"
#include "compress/brotli_words.h"
#include "compress/input_window.h"

namespace brokit::compress {

namespace {

using namespace brotli;

struct Level {
    uint32_t blockBits, hashBits, depth, lazy;
    uint32_t literalTypes, otherTypes;
    bool contexts, allModes, words;
    uint32_t passes;   // over the cheapest path; 0 for none
    uint32_t nice;     // for those
};
constexpr Level kLevels[12] = {
    {16, 15, 1, 0, 1, 1, false, false, false, 0, 0},   {16, 15, 2, 0, 1, 1, false, false, false, 0, 0},
    {17, 16, 4, 0, 1, 1, false, false, false, 0, 0},   {17, 16, 8, 0, 1, 1, false, false, false, 0, 0},
    {18, 16, 12, 1, 2, 2, false, false, false, 0, 0},  {18, 16, 16, 1, 2, 4, true, false, true, 0, 0},
    {18, 17, 32, 2, 4, 4, true, false, true, 0, 0},    {19, 17, 64, 2, 4, 8, true, false, true, 0, 0},
    {19, 17, 128, 3, 8, 8, true, false, true, 0, 0},   {19, 17, 256, 4, 16, 16, true, true, true, 0, 0},
    {19, 17, 64, 4, 16, 16, true, true, true, 2, 128}, {19, 17, 256, 4, 16, 16, true, true, true, 4, 325},
};

class Encoder final : public Stream {
public:
    explicit Encoder(const EncoderOptions& o)
        : level_(kLevels[o.level == EncoderOptions::kDefaultLevel ? 11 : std::clamp(o.level, 0, 11)]) {
        windowBits_ = o.windowBits ? uint32_t(std::clamp(o.windowBits, 10, 24)) : 22;
        if (!o.windowBits) {
            while (windowBits_ > 10 && o.contentSize <= (uint64_t{1} << (windowBits_ - 1)) - 16) --windowBits_;
        }
        if (o.mode == BrotliMode::Font) meta_.distances = {1, 12};
        meta_.literalTypes = level_.literalTypes;
        meta_.otherTypes = level_.otherTypes;
        meta_.contexts = level_.contexts;
        meta_.allModes = level_.allModes;
        words_ = level_.words && dictionary();
        window_.setup(windowBits_, size_t{1} << level_.blockBits);
        if (level_.passes) {
            tree_.setup(windowBits_, level_.hashBits);
        } else {
            finder_.setup(windowBits_, level_.hashBits, 4);
        }
        if (windowBits_ == 16) {
            writer_.put(0, 1);
        } else if (windowBits_ == 17) {
            writer_.put(1, 7);
        } else if (windowBits_ > 17) {
            writer_.put(1 | (windowBits_ - 17) << 1, 4);
        } else {
            writer_.put(1 | (windowBits_ - 8) << 4, 7);
        }
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        for (;;) {
            if (!pending_.drain(out)) return Status::OutputFull;
            if (over_) return Status::End;
            if (!in.empty() && !window_.full()) {
                flushed_ = false;
                if (const uint32_t drop = window_.take(in)) level_.passes ? tree_.slide(drop) : finder_.slide(drop);
            }
            if (window_.full()) {
                encodeBlock();
                continue;
            }
            if (op == Op::Process) return Status::Ok;
            if (window_.waiting()) {
                encodeBlock();
            } else if (op == Op::Finish) {
                writer_.put(3, 2);   // the last meta-block, and empty
                writer_.align();
                over_ = true;
            } else if (!flushed_) {
                writer_.put(6, 6);   // a meta-block of no metadata, which ends on a whole byte
                writer_.align();
                flushed_ = true;
            } else {
                return Status::Ok;
            }
        }
    }

private:
    struct Copy {
        uint32_t copy = 0, length = 0, code = 0, distance = 0;   // distance 0 for a word
        int score = 0;
    };

    uint32_t reach(uint32_t pos) const { return std::min((1u << windowBits_) - 16, pos); }

    void encodeBlock() {
        const uint8_t* data = window_.data();
        const uint32_t from = uint32_t(window_.start()), end = uint32_t(window_.end());
        const Ring before = ring_;
        const BitWriter::Mark mark = writer_.mark();
        if (level_.passes) {
            thorough(data, from, end);
        } else {
            MetaBlock(data, from, end - from, greedy(data, from, end), meta_).write(writer_);
        }
        if (writer_.bytes() - mark.size > size_t{end - from} + 4) {
            writer_.rewind(mark);
            ring_ = before;
            writePlainBlock(writer_, data + from, end - from);
        }
        window_.encoded();
    }

    // How many bits a meta-block takes.
    uint64_t measure(const MetaBlock& m) {
        const BitWriter::Mark mark = writer_.mark();
        m.write(writer_);
        const BitWriter::Mark after = writer_.mark();
        writer_.rewind(mark);
        return uint64_t(after.size - mark.size) * 8 + after.count - mark.count;
    }

    void thorough(const uint8_t* data, uint32_t from, uint32_t end) {
        const uint32_t size = end - from;
        const PathTask task{data, from, end, (1u << windowBits_) - 16, level_.nice, ring_};
        found_.search(tree_, data, from, end, task.reach, level_.depth, level_.nice, words_);
        from_ = from;

        const std::vector<Command> first = greedy(data, from, end);
        MetaBlock best(data, from, size, first, meta_);
        Ring bestRing = ring_;
        uint64_t least = measure(best);
        MetaBlockOptions options = meta_;
        options.thorough = true;
        const auto consider = [&](MetaBlock&& m) {
            const uint64_t bits = measure(m);
            if (bits >= least) return;
            least = bits;
            best = std::move(m);
            bestRing = ring_;
        };
        MetaBlock start(data, from, size, first, options);
        BlockCosts costs = start.costs();
        consider(std::move(start));
        for (uint32_t pass = 0; pass < level_.passes; ++pass) {
            const uint64_t was = least;
            MetaBlock next(data, from, size, cheapestPath(task, found_, costs, ring_), options);
            costs = next.costs();
            consider(std::move(next));
            if (pass && least > was - was / 2048) break;   // it has settled
        }
        best.write(writer_);
        ring_ = bestRing;
    }

    static int score(uint32_t copy, uint32_t distance) {
        return 135 * int(copy) - 30 * int(log2Floor(distance));
    }

    Copy longest(const uint8_t* data, uint32_t pos, uint32_t end) {
        Copy best;
        const uint32_t most = end - pos, far = reach(pos);
        for (uint32_t k = 0; k < (level_.depth < 4 ? 1u : 4u); ++k) {
            const uint32_t d = ring_.d[k];
            if (d > far) continue;
            const uint32_t n = sameBytes(data + pos - d, data + pos, most);
            if (n < (k ? 3u : 2u)) continue;
            const int s = 135 * int(n) + (k ? -40 : 15);
            if (s > best.score) best = {n, n, k, d, s};
        }
        const auto match = [&](uint32_t n, uint32_t d) {
            const int s = score(n, d);
            if (s > best.score) best = {n, n, ring_.code(d), d, s};
            return true;
        };
        const auto word = [&](const Word& w) {
            const uint32_t d = far + 1 + w.address;
            const int s = score(w.copy, d);
            if (s > best.score) best = {w.copy, w.length, d + 15, 0, s};
        };
        if (level_.passes) {
            const uint32_t k = pos - from_;
            for (size_t m = found_.first[k]; m < found_.first[k + 1]; ++m) {
                if (found_.matches[m].length >= 4) match(found_.matches[m].length, found_.matches[m].distance);
            }
            for (size_t m = found_.firstWord[k]; m < found_.firstWord[k + 1]; ++m) word(found_.words[m]);
            return best;
        }
        finder_.each(data, pos, end, most, far, level_.depth, 0, match);
        if (words_ && best.copy < kMaxWord && wordsFound_ >= wordsTried_ >> 7) {
            ++wordsTried_;
            const int was = best.score;
            Words::get().each(data + pos, most, word);
            if (best.score > was && best.score > kWorth) ++wordsFound_;
        }
        return best;
    }

    static constexpr int kWorth = 100;

    std::vector<Command> greedy(const uint8_t* data, uint32_t from, uint32_t end) {
        std::vector<Command> commands;
        uint32_t literals = from, pos = from;
        while (pos < end) {
            Copy c = longest(data, pos, end);
            if (c.score <= kWorth) {
                // Where nothing repeats, look less often.
                const uint32_t dull = level_.depth <= 16 ? (pos - literals) >> 8 : 0;
                pos += 1 + std::min(dull, 16u);
                continue;
            }
            for (uint32_t k = 0; k < level_.lazy && pos + 1 < end; ++k) {
                const Copy later = longest(data, pos + 1, end);
                if (later.score < c.score + 175) break;
                c = later;
                ++pos;
            }
            commands.push_back({pos - literals, c.copy, c.length, c.code});
            if (c.distance) ring_.push(c.distance, c.code);
            pos += c.copy;
            literals = pos;
            if (level_.depth < 4 && c.copy > 16) finder_.skip(pos - 4);
        }
        if (literals < end) commands.push_back({end - literals, 0, 0, 0});
        return commands;
    }

    Level level_;
    uint32_t windowBits_ = 22;
    MetaBlockOptions meta_;
    bool words_ = false, over_ = false, flushed_ = false;
    uint32_t wordsTried_ = 0, wordsFound_ = 0;
    Ring ring_;
    InputWindow window_;
    MatchFinder finder_;
    TreeFinder tree_;         // at the levels with passes
    Candidates found_;        // of the block from `from_`
    uint32_t from_ = 0;
    Pending pending_;
    BitWriter writer_{pending_.bytes};
};

}  // namespace

std::unique_ptr<Stream> makeBrotliEncoder(const EncoderOptions& options) {
    return std::make_unique<Encoder>(options);
}

}  // namespace brokit::compress
