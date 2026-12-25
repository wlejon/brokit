// Rar as it is since version 5: blocks with headers, and files packed by
// matches and prefix codes, with filters for what they hold. Archives in
// several volumes and encrypted ones are refused.

#include "compress/archive.h"

#include <algorithm>
#include <array>
#include <bit>
#include <deque>

namespace brokit::compress {

namespace {

constexpr uint64_t kMostHeader = 2 * 1024 * 1024;
constexpr uint32_t kMainSymbols = 306, kDistanceSymbols = 64, kLowSymbols = 16, kRepeatSymbols = 44, kLengthSymbols = 20;
constexpr uint32_t kMostFilter = 4 * 1024 * 1024;

struct Damaged {
    const char* why = "the rar file is damaged";
};

uint32_t little(const uint8_t* p) {
    return uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16 | uint32_t(p[3]) << 24;
}
void putLittle(uint8_t* p, uint32_t v) {
    for (int k = 0; k < 4; ++k) p[k] = uint8_t(v >> (8 * k));
}

class Bytes {
public:
    explicit Bytes(std::span<const uint8_t> b) : bytes_(b) {}
    size_t left() const { return bytes_.size(); }
    std::span<const uint8_t> take(uint64_t n) {
        if (n > bytes_.size()) throw Damaged{};
        const auto b = bytes_.first(size_t(n));
        bytes_ = bytes_.subspan(size_t(n));
        return b;
    }
    uint64_t number() {
        uint64_t v = 0;
        for (uint32_t k = 0; k < 64; k += 7) {
            const uint8_t b = take(1)[0];
            v |= uint64_t(b & 0x7F) << k;
            if (!(b & 0x80)) return v;
        }
        throw Damaged{};
    }
    uint32_t word() { return little(take(4).data()); }
    std::string text() {
        const auto b = take(number());
        return std::string(b.begin(), b.end());
    }

private:
    std::span<const uint8_t> bytes_;
};

// ---- the packing -------------------------------------------------------------------------

// Bits, highest first, of a block that lies whole in memory with zeros after it.
class Bits {
public:
    static constexpr size_t kZeros = 16;
    void begin(const uint8_t* data) {
        data_ = data;
        at_ = 0;
    }
    uint64_t at() const { return at_; }   // in bits
    uint32_t peek16() const {
        const uint8_t* p = data_ + at_ / 8;
        const uint32_t v = uint32_t(p[0]) << 16 | uint32_t(p[1]) << 8 | p[2];
        return v >> (8 - at_ % 8) & 0xFFFF;
    }
    void drop(uint32_t n) { at_ += n; }
    uint32_t take(uint32_t n) {
        uint32_t v = 0;
        while (n > 16) {
            v = v << 16 | peek16();
            drop(16);
            n -= 16;
        }
        if (!n) return v;
        v = v << n | peek16() >> (16 - n);
        drop(n);
        return v;
    }

private:
    const uint8_t* data_ = nullptr;
    uint64_t at_ = 0;
};

class Table {
public:
    void build(std::span<const uint8_t> lengths) {
        std::array<uint32_t, 16> count{};
        for (uint8_t l : lengths) ++count[l];
        count[0] = 0;
        uint32_t code = 0, place = 0;
        for (uint32_t l = 1; l < 16; ++l) {
            code <<= 1;
            offset_[l] = place - code;
            for (size_t s = 0; s < lengths.size(); ++s) if (lengths[s] == l) symbols_[place++] = uint16_t(s);
            code += count[l];
            if (code > 1u << l) throw Damaged{};
            end_[l] = code << (16 - l);
        }
        quick_.fill(0);
        for (uint32_t k = 0; k < quick_.size(); ++k) {
            const uint32_t next = k << (16 - kQuick);
            uint32_t l = 1;
            while (l <= kQuick && next >= end_[l]) ++l;
            if (l <= kQuick) quick_[k] = uint16_t(symbols_[(next >> (16 - l)) + offset_[l]] << 4 | l);
        }
    }
    uint32_t read(Bits& in) const {
        const uint32_t next = in.peek16();
        if (const uint32_t q = quick_[next >> (16 - kQuick)]) {
            in.drop(q & 15);
            return q >> 4;
        }
        uint32_t l = kQuick + 1;
        while (l < 16 && next >= end_[l]) ++l;
        if (l == 16) throw Damaged{};
        in.drop(l);
        return symbols_[(next >> (16 - l)) + offset_[l]];
    }

private:
    static constexpr uint32_t kQuick = 10;
    std::array<uint32_t, 16> end_{}, offset_{};
    std::array<uint16_t, kMainSymbols> symbols_{};
    std::array<uint16_t, 1 << kQuick> quick_{};
};

// Gives up to `n` bytes of the file's packed data.
class Packed {
public:
    virtual ~Packed() = default;
    virtual size_t packed(std::span<uint8_t> to) = 0;
};

class Unpacker {
public:
    /// A file of `size` bytes; `solid` goes on with the window of the one before it.
    void begin(Packed& from, uint64_t size, uint64_t window, bool solid) {
        from_ = &from;
        if (!solid || window_.empty()) {
            // (Room for the largest filter to wait in.)
            const size_t want = size_t(std::bit_ceil(std::max<uint64_t>(window, 8u << 20)));
            if (window_.size() != want) window_.assign(want, 0);
            made_ = 0;
            reach_ = window;
            recent_.fill(0);
            lastLength_ = 0;
            haveTables_ = false;
        }
        given_ = start_ = made_;
        end_ = start_ + size;
        filters_.clear();
        ready_.clear();
        readyAt_ = 0;
        inBlock_ = lastBlock_ = false;
    }

    size_t read(std::span<uint8_t> to) {
        size_t done = 0;
        while (done < to.size() && (readyAt_ < ready_.size() || given_ < end_)) {
            if (readyAt_ < ready_.size()) {
                const size_t n = std::min(to.size() - done, ready_.size() - readyAt_);
                std::copy_n(ready_.begin() + std::ptrdiff_t(readyAt_), n, to.begin() + std::ptrdiff_t(done));
                readyAt_ += n;
                done += n;
                continue;
            }
            const bool filtered = !filters_.empty() && filters_.front().from == given_;
            if (filtered && made_ >= given_ + filters_.front().size) {
                apply(filters_.front());
                given_ += filters_.front().size;
                filters_.pop_front();
                continue;
            }
            const uint64_t until = filters_.empty() ? made_ : std::min(made_, filters_.front().from);
            if (filtered || until == given_) {
                some();
                continue;
            }
            const size_t mask = window_.size() - 1, at = size_t(given_) & mask;
            const size_t n = size_t(std::min<uint64_t>({to.size() - done, until - given_, window_.size() - at}));
            std::copy_n(window_.begin() + std::ptrdiff_t(at), n, to.begin() + std::ptrdiff_t(done));
            given_ += n;
            done += n;
        }
        return done;
    }

private:
    struct Filter {
        uint64_t from;
        uint32_t size;
        uint32_t kind, channels;
    };

    void exactly(std::span<uint8_t> to) {
        if (from_->packed(to) != to.size()) throw Damaged{"the rar file is cut short"};
    }

    void beginBlock() {
        if (lastBlock_) throw Damaged{};
        std::array<uint8_t, 5> head;
        exactly({head.data(), 2});
        const uint8_t flags = head[0];
        const uint32_t bytes = (flags >> 3 & 3) + 1;
        if (bytes == 4) throw Damaged{};
        exactly({head.data() + 2, bytes});
        uint32_t size = 0;
        for (uint32_t k = 0; k < bytes; ++k) size |= uint32_t(head[2 + k]) << (8 * k);
        if (uint8_t(0x5A ^ flags ^ size ^ size >> 8 ^ size >> 16) != head[1] || !size) throw Damaged{};
        block_.resize(size + Bits::kZeros);
        exactly({block_.data(), size});
        std::fill_n(block_.begin() + size, Bits::kZeros, uint8_t(0));
        bits_.begin(block_.data());
        blockEnd_ = uint64_t{size - 1} * 8 + (flags & 7) + 1;
        lastBlock_ = flags & 0x40;
        inBlock_ = true;
        if (flags & 0x80) tables();
        if (!haveTables_) throw Damaged{};
    }

    void tables() {
        std::array<uint8_t, kLengthSymbols> lengths{};
        for (uint32_t k = 0; k < kLengthSymbols; ++k) {
            const uint32_t l = bits_.take(4);
            if (l < 15) {
                lengths[k] = uint8_t(l);
                continue;
            }
            const uint32_t zeros = bits_.take(4);
            if (!zeros) {
                lengths[k] = 15;
            } else {
                k += zeros + 1;   // (and one more by the loop)
            }
        }
        Table codes;
        codes.build(lengths);
        std::array<uint8_t, kMainSymbols + kDistanceSymbols + kLowSymbols + kRepeatSymbols> all{};
        for (uint32_t k = 0; k < all.size();) {
            if (bits_.at() > blockEnd_) throw Damaged{};
            const uint32_t s = codes.read(bits_);
            if (s < 16) {
                all[k++] = uint8_t(s);
                continue;
            }
            const uint32_t n = s & 1 ? bits_.take(7) + 11 : bits_.take(3) + 3;
            if (s < 18 && !k) throw Damaged{};
            const uint8_t l = s < 18 ? all[k - 1] : uint8_t(0);
            for (uint32_t j = 0; j < n && k < all.size(); ++j) all[k++] = l;
        }
        const std::span<const uint8_t> a(all);
        main_.build(a.first(kMainSymbols));
        distance_.build(a.subspan(kMainSymbols, kDistanceSymbols));
        low_.build(a.subspan(kMainSymbols + kDistanceSymbols, kLowSymbols));
        repeat_.build(a.last(kRepeatSymbols));
        haveTables_ = true;
    }

    uint32_t length(uint32_t slot) {
        if (slot < 8) return 2 + slot;
        const uint32_t bits = slot / 4 - 1;
        return 2 + ((4 | (slot & 3)) << bits) + bits_.take(bits);
    }

    void copy(uint64_t distance, uint32_t n) {
        if (!distance || distance > made_ || distance > reach_ || n > end_ - made_) throw Damaged{};
        const size_t mask = window_.size() - 1;
        for (; n; --n, ++made_) window_[size_t(made_) & mask] = window_[size_t(made_ - distance) & mask];
    }

    // Unpacks about 64 KB more, or up to a filter's beginning.
    void some() {
        const uint64_t until = std::min(end_, made_ + 65536);
        while (made_ < until) {
            if (!inBlock_) beginBlock();
            if (bits_.at() >= blockEnd_) {
                if (bits_.at() > blockEnd_) throw Damaged{};
                inBlock_ = false;
                continue;
            }
            const uint32_t s = main_.read(bits_);
            if (s < 256) {
                window_[size_t(made_++) & (window_.size() - 1)] = uint8_t(s);
            } else if (s >= 262) {
                uint32_t n = length(s - 262);
                const uint32_t slot = distance_.read(bits_);
                uint64_t d = slot + 1;
                if (slot >= 4) {
                    const uint32_t bits = slot / 2 - 1;
                    d = 1 + (uint64_t{2 | (slot & 1)} << bits);
                    if (bits < 4) {
                        d += bits_.take(bits);
                    } else {
                        d += uint64_t{bits_.take(bits - 4)} << 4;
                        d += low_.read(bits_);
                    }
                }
                n += uint32_t(d > 0x100) + uint32_t(d > 0x2000) + uint32_t(d > 0x40000);
                recent_ = {d, recent_[0], recent_[1], recent_[2]};
                lastLength_ = n;
                copy(d, n);
            } else if (s == 256) {
                filter();
            } else if (s == 257) {
                if (lastLength_) copy(recent_[0], lastLength_);
            } else {
                const uint32_t k = s - 258;
                const uint64_t d = recent_[k];
                for (uint32_t j = k; j; --j) recent_[j] = recent_[j - 1];
                recent_[0] = d;
                lastLength_ = length(repeat_.read(bits_));
                copy(d, lastLength_);
            }
        }
    }

    uint32_t filterNumber() {
        const uint32_t bytes = bits_.take(2) + 1;
        uint32_t v = 0;
        for (uint32_t k = 0; k < bytes; ++k) v |= bits_.take(8) << (8 * k);
        return v;
    }
    void filter() {
        Filter f{};
        f.from = made_ + filterNumber();
        f.size = filterNumber();
        f.kind = bits_.take(3);
        if (f.kind == 0) f.channels = bits_.take(5) + 1;
        const uint64_t before = filters_.empty() ? given_ : filters_.back().from + filters_.back().size;
        if (f.kind > 3 || f.size > kMostFilter || f.from < before || f.from + f.size > end_ || filters_.size() > 8192) throw Damaged{};
        if (f.size) filters_.push_back(f);
    }

    void apply(const Filter& f) {
        std::vector<uint8_t> data(f.size);
        const size_t mask = window_.size() - 1;
        for (size_t k = 0; k < data.size(); ++k) data[k] = window_[size_t(f.from + k) & mask];
        const uint32_t offset = uint32_t(f.from - start_);
        const size_t n = data.size();
        if (f.kind == 0) {
            // Differences, channel after channel.
            ready_.resize(n);
            size_t at = 0;
            for (uint32_t c = 0; c < f.channels; ++c) {
                uint8_t last = 0;
                for (size_t k = c; k < n; k += f.channels) ready_[k] = last = uint8_t(last - data[at++]);
            }
            readyAt_ = 0;
            return;
        }
        if (f.kind == 3) {
            for (size_t k = 0; k + 3 < n; k += 4) {
                if (data[k + 3] != 0xEB) continue;
                putLittle(&data[k], ((little(&data[k]) & 0xFFFFFF) - (offset + uint32_t(k)) / 4 & 0xFFFFFF) | 0xEB000000);
            }
        } else {
            constexpr uint32_t kFile = 0x1000000;
            for (size_t k = 0; k + 4 < n;) {
                const uint8_t b = data[k++];
                if (b != 0xE8 && !(f.kind == 2 && b == 0xE9)) continue;
                const uint32_t at = (offset + uint32_t(k)) % kFile, to = little(&data[k]);
                if (to >> 31) {
                    if (!((to + at) >> 31)) putLittle(&data[k], to + kFile);
                } else if ((to - kFile) >> 31) {
                    putLittle(&data[k], to - at);
                }
                k += 4;
            }
        }
        ready_ = std::move(data);
        readyAt_ = 0;
    }

    Packed* from_ = nullptr;
    std::vector<uint8_t> window_, block_, ready_;
    size_t readyAt_ = 0;
    uint64_t reach_ = 0;
    // Since the window was last emptied: what is unpacked, what is handed out, and the file.
    uint64_t made_ = 0, given_ = 0, start_ = 0, end_ = 0;
    std::deque<Filter> filters_;
    Bits bits_;
    uint64_t blockEnd_ = 0;
    bool inBlock_ = false, lastBlock_ = false, haveTables_ = false;
    Table main_, distance_, low_, repeat_;
    std::array<uint64_t, 4> recent_{};
    uint32_t lastLength_ = 0;
};

// ---- the file ----------------------------------------------------------------------------

class RarReader final : public ArchiveReader, private Packed {
public:
    RarReader(std::unique_ptr<Source> source, const ArchiveOptions& o)
        : source_(std::move(source)), maxWindow_(uint64_t{1} << std::clamp(o.maxWindowBits, 17, 32)) {
        std::array<uint8_t, 8> mark;
        if (source_->read(mark) != mark.size() || !std::equal(mark.begin(), mark.end(), "Rar!\x1A\x07\x01")) {
            fail("this is not a rar file");
        }
    }
    const char* format() const override { return "rar"; }

    bool next(ArchiveEntry& entry) override {
        if (!error_.empty() || over_) return false;
        try {
            // What is solid needs all that came before it, read or not.
            if (open_ && solidArchive_ && method_) {
                std::vector<uint8_t> waste(64 * 1024);
                while (open_) take(waste);
            }
            open_ = false;
            for (;;) {
                skip(packedLeft_);
                packedLeft_ = 0;
                if (!block(entry)) return false;
                if (found_) return true;
            }
        } catch (const Damaged& d) {
            return fail(source_->error().empty() ? d.why : source_->error());
        }
    }

    size_t read(std::span<uint8_t> to) override {
        if (!open_ || !error_.empty()) return 0;
        try {
            return take(to);
        } catch (const Damaged& d) {
            fail(source_->error().empty() ? d.why : source_->error());
            return 0;
        }
    }

private:
    size_t packed(std::span<uint8_t> to) override {
        const size_t n = size_t(std::min<uint64_t>(to.size(), packedLeft_));
        const size_t got = n ? source_->read(to.first(n)) : 0;
        packedLeft_ -= got;
        return got;
    }

    size_t take(std::span<uint8_t> to) {
        size_t n = 0;
        to = to.first(size_t(std::min<uint64_t>(to.size(), left_)));
        if (method_) {
            n = unpacker_.read(to);
        } else {
            n = packed(to);
        }
        if (n < to.size()) throw Damaged{"the rar file is cut short"};
        crc_ = crc32(to, crc_);
        left_ -= n;
        if (!left_) {
            open_ = false;
            if (hasCrc_ && crc_ != wantCrc_) throw Damaged{"the rar file is damaged: a checksum does not match"};
        }
        return n;
    }

    void skip(uint64_t n) {
        std::array<uint8_t, 16384> waste;
        while (n) {
            const size_t some = size_t(std::min<uint64_t>(n, waste.size()));
            if (source_->read({waste.data(), some}) != some) throw Damaged{"the rar file is cut short"};
            n -= some;
        }
    }

    // One header; `found_` when it is a file's.
    bool block(ArchiveEntry& entry) {
        found_ = false;
        std::array<uint8_t, 7> start;   // the checksum, and up to three bytes of the size
        size_t have = source_->read({start.data(), 5});
        if (!have && source_->error().empty()) {
            over_ = true;   // (a file without its last block)
            return false;
        }
        if (have != 5) throw Damaged{"the rar file is cut short"};
        while (start[have - 1] & 0x80) {
            if (have == start.size()) throw Damaged{};
            if (source_->read({start.data() + have, 1}) != 1) throw Damaged{"the rar file is cut short"};
            ++have;
        }
        const uint64_t size = Bytes({start.data() + 4, have - 4}).number();
        if (!size || size > kMostHeader) throw Damaged{};
        std::vector<uint8_t> header(start.begin() + 4, start.begin() + std::ptrdiff_t(have));
        const size_t from = header.size();
        header.resize(from + size_t(size));
        if (source_->read({header.data() + from, size_t(size)}) != size) throw Damaged{"the rar file is cut short"};
        if (crc32(header) != little(start.data())) throw Damaged{};

        Bytes in(std::span<const uint8_t>(header).subspan(from));
        const uint64_t type = in.number(), flags = in.number();
        const uint64_t extra = flags & 1 ? in.number() : 0;
        packedLeft_ = flags & 2 ? in.number() : 0;
        if (extra > in.left()) throw Damaged{};
        Bytes extras(std::span<const uint8_t>(header).last(size_t(extra)));
        switch (type) {
        case 1: {
            const uint64_t archive = in.number();
            if (archive & 1) throw Damaged{"the rar file is one of several volumes, which cannot be read"};
            solidArchive_ = archive & 4;
            return true;
        }
        case 2:
            if (flags & 0x18) throw Damaged{"the rar file is one of several volumes, which cannot be read"};
            file(in, extras, entry);
            found_ = true;
            return true;
        case 4: throw Damaged{"the rar file is encrypted"};
        case 5:
            over_ = true;
            return false;
        default: return true;   // (comments, recovery data and such)
        }
    }

    void file(Bytes& in, Bytes& extras, ArchiveEntry& entry) {
        using Kind = ArchiveEntry::Kind;
        entry = {};
        const uint64_t flags = in.number();
        entry.size = in.number();
        const uint64_t attributes = in.number();
        if (flags & 2) entry.modified = in.word();
        hasCrc_ = flags & 4;
        wantCrc_ = hasCrc_ ? in.word() : 0;
        const uint64_t packing = in.number(), system = in.number();
        entry.path = in.text();
        if (flags & 8) throw Damaged{"the rar file has a file of unknown size, which cannot be read"};
        if (flags & 1) entry.kind = Kind::Directory;
        entry.mode = system == 1 ? uint32_t(attributes) & 07777 : flags & 1 ? 0755 : 0644;

        bool encrypted = false;
        while (extras.left()) {
            Bytes e(extras.take(extras.number()));
            const uint64_t type = e.number();
            if (type == 1) {
                encrypted = true;
            } else if (type == 3) {
                const uint64_t what = e.number();
                if (!(what & 2)) continue;
                if (what & 1) {
                    entry.modified = e.word();
                    // The nanoseconds come after all the seconds.
                    const uint32_t others = uint32_t(what >> 2 & 1) + uint32_t(what >> 3 & 1);
                    if (what & 16) {
                        e.take(4 * others);
                        entry.modified += double(e.word() & 0x3FFFFFFF) / 1e9;
                    }
                } else {
                    const uint64_t low = e.word(), high = e.word();
                    entry.modified = double(high << 32 | low) / 1e7 - 11644473600.0;
                }
            } else if (type == 5) {
                const uint64_t kind = e.number();
                e.number();
                entry.target = e.text();
                entry.kind = kind >= 1 && kind <= 3 ? Kind::Symlink : kind == 4 || kind == 5 ? Kind::Hardlink : Kind::Other;
            } else if (type == 6) {
                const uint64_t what = e.number();
                if (what & 1) entry.user = e.text();
                if (what & 2) entry.group = e.text();
                if (what & 4) entry.uid = uint32_t(e.number());
                if (what & 8) entry.gid = uint32_t(e.number());
            }
        }

        if (entry.kind != Kind::File) entry.size = 0;
        left_ = entry.size;
        crc_ = 0;
        method_ = uint32_t(packing >> 7 & 7);
        if (!left_) return;
        if (encrypted) throw Damaged{"the rar file is encrypted"};
        open_ = true;
        if (!method_) return;
        if (packing & 63 || method_ > 5) throw Damaged{"the rar file is packed by a method that is not known"};
        const uint64_t window = uint64_t{128 * 1024} << (packing >> 10 & 15);
        if (window > maxWindow_) throw Damaged{"the rar file needs a larger window than is allowed"};
        unpacker_.begin(*this, left_, window, packing & 64);
    }

    std::unique_ptr<Source> source_;
    uint64_t maxWindow_;
    bool over_ = false, open_ = false, found_ = false, solidArchive_ = false, hasCrc_ = false;
    uint32_t method_ = 0, crc_ = 0, wantCrc_ = 0;
    uint64_t left_ = 0, packedLeft_ = 0;
    Unpacker unpacker_;
};

}  // namespace

std::unique_ptr<ArchiveReader> openRar(std::unique_ptr<Source> source, const ArchiveOptions& options) {
    return std::make_unique<RarReader>(std::move(source), options);
}

}  // namespace brokit::compress
