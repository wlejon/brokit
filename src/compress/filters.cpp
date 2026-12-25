#include "compress/filters.h"

#include <algorithm>
#include <array>

namespace brokit::compress {

namespace {

uint32_t little(const uint8_t* p) {
    return uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16 | uint32_t(p[3]) << 24;
}
void putLittle(uint8_t* p, uint32_t v) {
    for (int k = 0; k < 4; ++k) p[k] = uint8_t(v >> (8 * k));
}
uint32_t big(const uint8_t* p) {
    return uint32_t(p[0]) << 24 | uint32_t(p[1]) << 16 | uint32_t(p[2]) << 8 | p[3];
}
void putBig(uint8_t* p, uint32_t v) {
    for (int k = 0; k < 4; ++k) p[k] = uint8_t(v >> (24 - 8 * k));
}

// Each turns what it can of `n` bytes at address `ip` back, and answers how
// many are settled: the rest needs what follows it.
class X86 {
public:
    size_t operator()(uint8_t* data, size_t n, uint32_t ip) {
        if (n < 5) return 0;
        const size_t limit = n - 4;
        size_t at = 0;
        size_t before = size_t(0) - 1;   // where the last E8 or E9 was
        uint32_t mask = mask_ & 7;
        for (;;) {
            while (at < limit && (data[at] & 0xFE) != 0xE8) ++at;
            const size_t gap = at - before;
            before = at;
            if (at >= limit) {
                mask_ = gap > 3 ? 0 : (mask << (gap - 1)) & 7;
                return at;
            }
            if (gap > 3) {
                mask = 0;
            } else {
                mask = (mask << (gap - 1)) & 7;
                if (mask) {
                    // (Which of the bytes before it could belong to an address that was converted.)
                    static constexpr std::array<bool, 8> kAllowed{true, true, true, false, true, false, false, false};
                    static constexpr std::array<uint8_t, 8> kNumber{0, 1, 2, 2, 3, 3, 3, 3};
                    const uint8_t b = data[at + 4 - kNumber[mask]];
                    if (!kAllowed[mask] || b == 0 || b == 0xFF) {
                        mask = ((mask << 1) & 7) | 1;
                        ++at;
                        continue;
                    }
                }
            }
            if (data[at + 4] != 0 && data[at + 4] != 0xFF) {
                mask = ((mask << 1) & 7) | 1;
                ++at;
                continue;
            }
            uint32_t v = little(data + at + 1), to;
            for (;;) {
                to = v - (ip + uint32_t(at) + 5);
                if (!mask) break;
                static constexpr std::array<uint8_t, 8> kNumber{0, 1, 2, 2, 3, 3, 3, 3};
                const uint32_t index = kNumber[mask] * 8;
                const uint8_t b = uint8_t(to >> (24 - index));
                if (b != 0 && b != 0xFF) break;
                v = to ^ ((1u << (32 - index)) - 1);
            }
            putLittle(data + at + 1, (to & 0x01FFFFFF) | (0u - (to >> 24 & 1)) << 24);
            at += 5;
            mask = 0;
            before = at - 1;
        }
    }

private:
    uint32_t mask_ = 0;
};

size_t powerPc(uint8_t* data, size_t n, uint32_t ip) {
    size_t k = 0;
    for (; k + 4 <= n; k += 4) {
        const uint32_t v = big(data + k);
        if ((v & 0xFC000003) == 0x48000001) putBig(data + k, 0x48000001 | ((v - ip - uint32_t(k)) & 0x03FFFFFC));
    }
    return k;
}

size_t arm(uint8_t* data, size_t n, uint32_t ip) {
    size_t k = 0;
    for (; k + 4 <= n; k += 4) {
        if (data[k + 3] != 0xEB) continue;
        const uint32_t v = little(data + k);
        const uint32_t to = ((v & 0xFFFFFF) << 2) - (ip + uint32_t(k) + 8);
        putLittle(data + k, 0xEB000000 | (to >> 2 & 0xFFFFFF));
    }
    return k;
}

size_t armThumb(uint8_t* data, size_t n, uint32_t ip) {
    size_t k = 0;
    while (k + 4 <= n) {
        const uint32_t a = data[k] | uint32_t(data[k + 1]) << 8, b = data[k + 2] | uint32_t(data[k + 3]) << 8;
        if ((a & 0xF800) != 0xF000 || (b & 0xF800) != 0xF800) {
            k += 2;
            continue;
        }
        const uint32_t to = (((a & 0x7FF) << 11 | (b & 0x7FF)) << 1) - (ip + uint32_t(k) + 4);
        const uint32_t half = to >> 1;
        putLittle(data + k, 0xF800F000 | (half >> 11 & 0x7FF) | (half & 0x7FF) << 16);
        k += 4;
    }
    return k;
}

size_t sparc(uint8_t* data, size_t n, uint32_t ip) {
    size_t k = 0;
    for (; k + 4 <= n; k += 4) {
        uint32_t v = big(data + k);
        if (v >> 22 != 0x100 && v >> 22 != 0x1FF) continue;
        v = ((v << 2) - (ip + uint32_t(k))) >> 2;
        putBig(data + k, ((0u - (v >> 22 & 1)) << 22 & 0x3FFFFFFF) | (v & 0x3FFFFF) | 0x40000000);
    }
    return k;
}

size_t arm64(uint8_t* data, size_t n, uint32_t ip) {
    size_t k = 0;
    for (; k + 4 <= n; k += 4) {
        const uint32_t v = little(data + k), pc = ip + uint32_t(k);
        if (v >> 26 == 0x25) {
            putLittle(data + k, 0x94000000 | ((v - (pc >> 2)) & 0x03FFFFFF));
        } else if ((v & 0x9F000000) == 0x90000000) {
            // ADRP, within 512 MB either way.
            const uint32_t from = (v >> 29 & 3) | (v >> 3 & 0x1FFFFC);
            if ((from + 0x020000) & 0x1C0000) continue;
            const uint32_t to = from - (pc >> 12);
            putLittle(data + k, (v & 0x9000001F) | (to & 3) << 29 | (to & 0x03FFFC) << 3 | ((0u - (to & 0x020000)) & 0xE00000));
        }
    }
    return k;
}

size_t ia64(uint8_t* data, size_t n, uint32_t ip) {
    static constexpr std::array<uint8_t, 32> kSlots{0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                                                    4, 4, 6, 6, 0, 0, 7, 7, 4, 4, 0, 0, 4, 4, 0, 0};
    size_t k = 0;
    for (; k + 16 <= n; k += 16) {
        const uint32_t mask = kSlots[data[k] & 31];
        for (uint32_t slot = 0; slot < 3; ++slot) {
            if (!(mask >> slot & 1)) continue;
            const uint32_t at = 5 + 41 * slot, bit = at & 7;
            uint8_t* const p = data + k + at / 8;
            uint64_t v = 0;
            for (uint32_t j = 0; j < 6; ++j) v |= uint64_t(p[j]) << (8 * j);
            uint64_t op = v >> bit;
            if ((op >> 37 & 15) != 5 || (op >> 9 & 7) != 0) continue;
            const uint32_t from = (uint32_t(op >> 13 & 0xFFFFF) | uint32_t(op >> 36 & 1) << 20) << 4;
            const uint32_t to = (from - (ip + uint32_t(k))) >> 4;
            op &= ~(uint64_t{0x8FFFFF} << 13);
            op |= uint64_t(to & 0xFFFFF) << 13 | uint64_t(to & 0x100000) << (36 - 20);
            v = (v & ((uint64_t{1} << bit) - 1)) | op << bit;
            for (uint32_t j = 0; j < 6; ++j) p[j] = uint8_t(v >> (8 * j));
        }
    }
    return k;
}

class BranchDecoder final : public Stream {
public:
    BranchDecoder(Branch kind, uint32_t start) : kind_(kind), ip_(start) {}

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        for (;;) {
            const size_t n = std::min(out.size(), settled_ - given_);
            std::copy_n(bytes_.begin() + std::ptrdiff_t(given_), n, out.begin());
            out = out.subspan(n);
            given_ += n;
            if (given_ < settled_) return Status::OutputFull;
            if (over_) return Status::End;
            bytes_.erase(bytes_.begin(), bytes_.begin() + std::ptrdiff_t(settled_));
            settled_ = given_ = 0;
            const size_t take = std::min(in.size(), kPiece - bytes_.size());
            bytes_.insert(bytes_.end(), in.begin(), in.begin() + std::ptrdiff_t(take));
            in = in.subspan(take);
            settled_ = turn();
            ip_ += uint32_t(settled_);
            if (op == Op::Finish && in.empty() && !settled_) {
                settled_ = bytes_.size();   // (too few to be an instruction)
                over_ = true;
            } else if (!settled_) {
                return Status::Ok;
            }
        }
    }

private:
    static constexpr size_t kPiece = 32 * 1024;
    size_t turn() {
        uint8_t* const p = bytes_.data();
        const size_t n = bytes_.size();
        switch (kind_) {
        case Branch::X86: return x86_(p, n, ip_);
        case Branch::PowerPc: return powerPc(p, n, ip_);
        case Branch::Ia64: return ia64(p, n, ip_);
        case Branch::Arm: return arm(p, n, ip_);
        case Branch::ArmThumb: return armThumb(p, n, ip_);
        case Branch::Sparc: return sparc(p, n, ip_);
        case Branch::Arm64: return arm64(p, n, ip_);
        }
        return n;
    }

    Branch kind_;
    uint32_t ip_;
    X86 x86_;
    std::vector<uint8_t> bytes_;
    size_t settled_ = 0, given_ = 0;
    bool over_ = false;
};

class DeltaDecoder final : public Stream {
public:
    explicit DeltaDecoder(uint32_t distance) : distance_(distance) {}
    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        const size_t n = std::min(in.size(), out.size());
        for (size_t k = 0; k < n; ++k, ++at_) {
            uint8_t& last = before_[(at_ - distance_) & 255];
            before_[at_ & 255] = out[k] = uint8_t(in[k] + last);
        }
        in = in.subspan(n);
        out = out.subspan(n);
        if (!in.empty()) return Status::OutputFull;
        return op == Op::Finish ? Status::End : Status::Ok;
    }

private:
    uint32_t distance_, at_ = 0;
    std::array<uint8_t, 256> before_{};
};

}  // namespace

std::unique_ptr<Stream> makeBranchDecoder(Branch kind, uint32_t start) { return std::make_unique<BranchDecoder>(kind, start); }

std::unique_ptr<Stream> makeDeltaDecoder(uint32_t distance) { return std::make_unique<DeltaDecoder>(distance); }

bool joinBcj2(std::span<const uint8_t> main, std::span<const uint8_t> calls, std::span<const uint8_t> jumps,
              std::span<const uint8_t> range, size_t size, std::vector<uint8_t>& out) {
    if (range.size() < 5 || range[0] != 0) return false;
    uint32_t span = UINT32_MAX, code = 0;
    size_t next = 5;
    for (size_t k = 1; k < 5; ++k) code = code << 8 | range[k];
    std::array<uint16_t, 258> model;
    model.fill(1024);
    out.clear();
    out.reserve(std::min(size, main.size() + calls.size() + jumps.size()));
    uint8_t before = 0;
    size_t at = 0, call = 0, jump = 0;
    while (out.size() < size) {
        if (at == main.size()) return false;
        const uint8_t b = main[at++];
        out.push_back(b);
        const bool branch = (b & 0xFE) == 0xE8 || (before == 0x0F && (b & 0xF0) == 0x80);
        if (!branch) {
            before = b;
            continue;
        }
        if (out.size() == size) break;
        uint16_t& p = model[b == 0xE8 ? before : b == 0xE9 ? 256 : 257];
        if (span < 1u << 24) {
            if (next == range.size()) return false;
            span <<= 8;
            code = code << 8 | range[next++];
        }
        const uint32_t bound = (span >> 11) * p;
        if (code < bound) {
            span = bound;
            p = uint16_t(p + ((2048 - p) >> 5));
            before = b;
            continue;
        }
        span -= bound;
        code -= bound;
        p = uint16_t(p - (p >> 5));
        const std::span<const uint8_t> from = b == 0xE8 ? calls : jumps;
        size_t& used = b == 0xE8 ? call : jump;
        if (from.size() - used < 4) return false;
        const uint32_t to = big(from.data() + used) - uint32_t(out.size() + 4);
        used += 4;
        for (int k = 0; k < 4 && out.size() < size; ++k) out.push_back(uint8_t(to >> (8 * k)));
        before = uint8_t(to >> 24);
    }
    return true;
}

}  // namespace brokit::compress
