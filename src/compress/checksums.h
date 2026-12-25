#pragma once

// The checksums of the formats here. crc32 itself is in stream.h.

#include <array>
#include <cstddef>
#include <cstdint>
#include <span>

namespace brokit::compress {

/// Begins with 1.
uint32_t adler32(std::span<const uint8_t> bytes, uint32_t before = 1);

/// ECMA-182's, as xz uses it.
uint64_t crc64(std::span<const uint8_t> bytes, uint64_t before = 0);

/// XXH32 with a seed of 0 (lz4's), over data that comes in pieces.
class Xxh32 {
public:
    void reset() { *this = Xxh32{}; }
    void add(std::span<const uint8_t> bytes);
    uint32_t value() const;

private:
    void stripe(const uint8_t* p);
    std::array<uint32_t, 4> v_{0x24234428, 0x85EBCA77, 0, 0x61C8864F};
    std::array<uint8_t, 16> hold_{};
    size_t held_ = 0;
    uint64_t total_ = 0;
};

class Sha256 {
public:
    void reset() { *this = Sha256{}; }
    void add(std::span<const uint8_t> bytes);
    std::array<uint8_t, 32> value() const;

private:
    void block(const uint8_t* p);
    std::array<uint32_t, 8> h_{0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                               0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
    std::array<uint8_t, 64> hold_{};
    size_t held_ = 0;
    uint64_t total_ = 0;
};

}  // namespace brokit::compress
