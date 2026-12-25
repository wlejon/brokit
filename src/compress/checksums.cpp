#include "compress/checksums.h"

#include "compress/stream.h"

#include <algorithm>
#include <bit>

namespace brokit::compress {

namespace {

// Eight tables, so that eight bytes go at once.
template <typename Word>
constexpr std::array<std::array<Word, 256>, 8> crcTables(Word polynomial) {
    std::array<std::array<Word, 256>, 8> t{};
    for (uint32_t k = 0; k < 256; ++k) {
        Word v = k;
        for (int b = 0; b < 8; ++b) v = Word(v & 1 ? (v >> 1) ^ polynomial : v >> 1);
        t[0][k] = v;
    }
    for (size_t j = 1; j < 8; ++j) {
        for (uint32_t k = 0; k < 256; ++k) t[j][k] = Word((t[j - 1][k] >> 8) ^ t[0][size_t(t[j - 1][k] & 255)]);
    }
    return t;
}

template <typename Word>
Word crc(const std::array<std::array<Word, 256>, 8>& t, std::span<const uint8_t> bytes, Word before) {
    Word v = Word(~before);
    const uint8_t* p = bytes.data();
    size_t n = bytes.size();
    for (; n >= 8; n -= 8, p += 8) {
        uint64_t w = v;
        for (size_t k = 0; k < 8; ++k) w ^= uint64_t(p[k]) << (8 * k);
        v = Word(t[7][w & 255] ^ t[6][w >> 8 & 255] ^ t[5][w >> 16 & 255] ^ t[4][w >> 24 & 255] ^
                 t[3][w >> 32 & 255] ^ t[2][w >> 40 & 255] ^ t[1][w >> 48 & 255] ^ t[0][w >> 56]);
    }
    for (; n; --n) v = Word((v >> 8) ^ t[0][size_t((v ^ *p++) & 255)]);
    return Word(~v);
}

uint32_t little32(const uint8_t* p) {
    return uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16 | uint32_t(p[3]) << 24;
}

// Hands `each` whole blocks, keeping what is left over for the next time.
template <size_t N, typename Each>
void inBlocks(std::array<uint8_t, N>& hold, size_t& held, std::span<const uint8_t> bytes, Each&& each) {
    const uint8_t* p = bytes.data();
    size_t n = bytes.size();
    if (held) {
        const size_t take = std::min(n, N - held);
        std::copy_n(p, take, hold.data() + held);
        held += take;
        p += take;
        n -= take;
        if (held < N) return;
        each(hold.data());
        held = 0;
    }
    for (; n >= N; p += N, n -= N) each(p);
    std::copy_n(p, n, hold.data());
    held = n;
}

constexpr uint32_t P1 = 0x9E3779B1, P2 = 0x85EBCA77, P3 = 0xC2B2AE3D, P4 = 0x27D4EB2F, P5 = 0x165667B1;

constexpr std::array<uint32_t, 64> kSha{
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};

}  // namespace

uint32_t crc32(std::span<const uint8_t> bytes, uint32_t before) {
    static constexpr auto kTables = crcTables<uint32_t>(0xEDB88320);
    return crc<uint32_t>(kTables, bytes, before);
}

uint64_t crc64(std::span<const uint8_t> bytes, uint64_t before) {
    static constexpr auto kTables = crcTables<uint64_t>(0xC96C5795D7870F42);
    return crc<uint64_t>(kTables, bytes, before);
}

uint32_t adler32(std::span<const uint8_t> bytes, uint32_t before) {
    uint32_t a = before & 0xFFFF, b = before >> 16;
    while (!bytes.empty()) {
        // (The most that cannot overflow.)
        const size_t n = std::min<size_t>(bytes.size(), 5552);
        for (size_t k = 0; k < n; ++k) {
            a += bytes[k];
            b += a;
        }
        a %= 65521;
        b %= 65521;
        bytes = bytes.subspan(n);
    }
    return b << 16 | a;
}

// ---- XXH32 ----------------------------------------------------------------------------

void Xxh32::stripe(const uint8_t* p) {
    for (size_t k = 0; k < 4; ++k) v_[k] = std::rotl(v_[k] + little32(p + 4 * k) * P2, 13) * P1;
}

void Xxh32::add(std::span<const uint8_t> bytes) {
    total_ += bytes.size();
    inBlocks(hold_, held_, bytes, [this](const uint8_t* p) { stripe(p); });
}

uint32_t Xxh32::value() const {
    uint32_t h = total_ >= 16
                     ? std::rotl(v_[0], 1) + std::rotl(v_[1], 7) + std::rotl(v_[2], 12) + std::rotl(v_[3], 18)
                     : P5;
    h += uint32_t(total_);
    size_t k = 0;
    for (; k + 4 <= held_; k += 4) h = std::rotl(h + little32(hold_.data() + k) * P3, 17) * P4;
    for (; k < held_; ++k) h = std::rotl(h + hold_[k] * P5, 11) * P1;
    h = (h ^ h >> 15) * P2;
    h = (h ^ h >> 13) * P3;
    return h ^ h >> 16;
}

// ---- SHA-256 --------------------------------------------------------------------------

void Sha256::block(const uint8_t* p) {
    std::array<uint32_t, 64> w;
    for (size_t k = 0; k < 16; ++k) {
        w[k] = uint32_t(p[4 * k]) << 24 | uint32_t(p[4 * k + 1]) << 16 | uint32_t(p[4 * k + 2]) << 8 | p[4 * k + 3];
    }
    for (size_t k = 16; k < 64; ++k) {
        const uint32_t x = w[k - 15], y = w[k - 2];
        w[k] = w[k - 16] + (std::rotr(x, 7) ^ std::rotr(x, 18) ^ x >> 3) + w[k - 7] +
               (std::rotr(y, 17) ^ std::rotr(y, 19) ^ y >> 10);
    }
    auto [a, b, c, d, e, f, g, h] = h_;
    for (size_t k = 0; k < 64; ++k) {
        const uint32_t one = h + (std::rotr(e, 6) ^ std::rotr(e, 11) ^ std::rotr(e, 25)) + ((e & f) ^ (~e & g)) + kSha[k] + w[k];
        const uint32_t two = (std::rotr(a, 2) ^ std::rotr(a, 13) ^ std::rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
        h = g;
        g = f;
        f = e;
        e = d + one;
        d = c;
        c = b;
        b = a;
        a = one + two;
    }
    const std::array<uint32_t, 8> add{a, b, c, d, e, f, g, h};
    for (size_t k = 0; k < 8; ++k) h_[k] += add[k];
}

void Sha256::add(std::span<const uint8_t> bytes) {
    total_ += bytes.size();
    inBlocks(hold_, held_, bytes, [this](const uint8_t* p) { block(p); });
}

std::array<uint8_t, 32> Sha256::value() const {
    Sha256 s = *this;
    std::array<uint8_t, 72> end{0x80};
    const size_t zeros = (119 - held_) % 64 + 1;   // with the 0x80, up to eight bytes before a whole block
    for (size_t k = 0; k < 8; ++k) end[zeros + k] = uint8_t(total_ * 8 >> (56 - 8 * k));
    s.add({end.data(), zeros + 8});
    std::array<uint8_t, 32> out;
    for (size_t k = 0; k < 32; ++k) out[k] = uint8_t(s.h_[k / 4] >> (24 - 8 * (k % 4)));
    return out;
}

}  // namespace brokit::compress
