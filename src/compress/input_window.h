#pragma once

// An encoder's input: the bytes not yet encoded, after as many of the ones
// before them as a match may reach.

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <span>
#include <vector>

namespace brokit::compress {

class InputWindow {
public:
    void setup(uint32_t windowBits, size_t block) {
        window_ = size_t{1} << windowBits;
        block_ = block;
        bytes_.clear();
        start_ = 0;
    }
    /// Bytes that count as already encoded.
    void preset(std::span<const uint8_t> before) {
        bytes_.assign(before.begin(), before.end());
        start_ = bytes_.size();
    }
    /// Takes input until a whole block waits. Answers how many of the oldest
    /// bytes went to make room, which is a multiple of the window.
    uint32_t take(std::span<const uint8_t>& in) {
        size_t drop = 0;
        if (start_ >= window_ * 2 && !in.empty()) {
            drop = (start_ / window_ - 1) * window_;
            bytes_.erase(bytes_.begin(), bytes_.begin() + std::ptrdiff_t(drop));
            start_ -= drop;
        }
        const size_t n = std::min(in.size(), block_ - waiting());
        bytes_.insert(bytes_.end(), in.begin(), in.begin() + std::ptrdiff_t(n));
        in = in.subspan(n);
        return uint32_t(drop);
    }
    const uint8_t* data() const { return bytes_.data(); }
    size_t start() const { return start_; }
    size_t end() const { return bytes_.size(); }
    size_t waiting() const { return bytes_.size() - start_; }
    bool full() const { return waiting() >= block_; }
    void encoded() { start_ = bytes_.size(); }

private:
    std::vector<uint8_t> bytes_;
    size_t start_ = 0, window_ = 0, block_ = 0;
};

/// What an encoder made and has not handed out.
class Pending {
public:
    std::vector<uint8_t> bytes;
    /// False while there is more than `out` had room for.
    bool drain(std::span<uint8_t>& out) {
        const size_t n = std::min(out.size(), bytes.size() - given_);
        std::copy_n(bytes.begin() + std::ptrdiff_t(given_), n, out.begin());
        out = out.subspan(n);
        given_ += n;
        if (given_ < bytes.size()) return false;
        bytes.clear();
        given_ = 0;
        return true;
    }

private:
    size_t given_ = 0;
};

}  // namespace brokit::compress
