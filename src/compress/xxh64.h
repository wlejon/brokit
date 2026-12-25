#pragma once

// XXH64, the checksum of Zstandard's frames, over data that comes in pieces.

#include <algorithm>
#include <array>
#include <bit>
#include <cstddef>
#include <cstdint>
#include <cstring>

namespace brokit::compress {

class Xxh64 {
public:
    void reset() { *this = Xxh64{}; }

    void add(const uint8_t* p, size_t n) {
        total_ += n;
        if (held_) {
            const size_t take = std::min(n, hold_.size() - held_);
            std::copy_n(p, take, hold_.data() + held_);
            held_ += take;
            p += take;
            n -= take;
            if (held_ < hold_.size()) return;
            stripe(hold_.data());
            held_ = 0;
        }
        for (; n >= 32; p += 32, n -= 32) stripe(p);
        std::copy_n(p, n, hold_.data());
        held_ = n;
    }

    uint64_t value() const {
        uint64_t h = P5;
        if (total_ >= 32) {
            h = std::rotl(v_[0], 1) + std::rotl(v_[1], 7) + std::rotl(v_[2], 12) + std::rotl(v_[3], 18);
            for (uint64_t v : v_) h = (h ^ round(0, v)) * P1 + P4;
        }
        h += total_;
        const uint8_t* p = hold_.data();
        size_t n = held_;
        for (; n >= 8; p += 8, n -= 8) h = std::rotl(h ^ round(0, read(p, 8)), 27) * P1 + P4;
        if (n >= 4) {
            h = std::rotl(h ^ (read(p, 4) * P1), 23) * P2 + P3;
            p += 4;
            n -= 4;
        }
        for (; n; ++p, --n) h = std::rotl(h ^ (*p * P5), 11) * P1;
        h = (h ^ (h >> 33)) * P2;
        h = (h ^ (h >> 29)) * P3;
        return h ^ (h >> 32);
    }

private:
    static constexpr uint64_t P1 = 0x9E3779B185EBCA87u, P2 = 0xC2B2AE3D27D4EB4Fu, P3 = 0x165667B19E3779F9u,
                              P4 = 0x85EBCA77C2B2AE63u, P5 = 0x27D4EB2F165667C5u;
    static uint64_t read(const uint8_t* p, size_t n) {
        uint64_t v = 0;
        for (size_t k = 0; k < n; ++k) v |= uint64_t(p[k]) << (8 * k);
        return v;
    }
    static uint64_t round(uint64_t v, uint64_t word) { return std::rotl(v + word * P2, 31) * P1; }
    void stripe(const uint8_t* p) {
        for (size_t k = 0; k < 4; ++k) v_[k] = round(v_[k], read(p + 8 * k, 8));
    }

    std::array<uint64_t, 4> v_{P1 + P2, P2, 0, 0 - P1};
    std::array<uint8_t, 32> hold_{};
    size_t held_ = 0;
    uint64_t total_ = 0;
};

}  // namespace brokit::compress
