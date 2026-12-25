#pragma once

// What a decoder has written: the window matches reach back into, and the part
// of it not yet handed to the caller. The bytes lie in one piece, so a copy
// never wraps, and the buffer grows with what is written, so a stream that
// claims a large window costs nothing until it fills it.

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <span>
#include <vector>

namespace brokit::compress {

class History {
public:
    /// Empties it; nothing may be waiting.
    void reset(size_t window, size_t slack) {
        window_ = window;
        slack_ = slack;
        cap_ = std::max(window + slack, buf_.size());
        pos_ = given_ = 0;
    }

    /// Makes room for `n` more bytes (at most half the slack). False when what
    /// is waiting has to be handed out first.
    bool room(size_t n) {
        if (buf_.size() - pos_ >= n) return true;
        if (cap_ - pos_ < n) {
            const size_t drop = pos_ > window_ ? std::min(given_, pos_ - window_) : 0;
            if (drop * 2 < slack_) return false;
            std::memmove(buf_.data(), buf_.data() + drop, pos_ - drop);
            pos_ -= drop;
            given_ -= drop;
        }
        if (buf_.size() - pos_ < n) {
            buf_.resize(std::min(cap_, std::max({buf_.size() * 2, pos_ + n, size_t{1} << 16})));
        }
        return buf_.size() - pos_ >= n;
    }

    size_t free() const { return buf_.size() - pos_; }
    size_t size() const { return pos_; }          // how far back a copy may reach
    size_t waiting() const { return pos_ - given_; }
    uint8_t* end() { return buf_.data() + pos_; }
    uint8_t back(size_t distance) const { return distance <= pos_ ? buf_[pos_ - distance] : uint8_t(0); }

    // Each needs its room made, and `distance` within size().
    void put(uint8_t b) { buf_[pos_++] = b; }
    void append(const uint8_t* p, size_t n) {
        if (n) std::memcpy(end(), p, n);
        pos_ += n;
    }
    void advance(size_t n) { pos_ += n; }
    void copy(size_t distance, size_t n) {
        uint8_t* to = end();
        const uint8_t* from = to - distance;
        if (distance >= n) {
            std::memcpy(to, from, n);
        } else if (distance == 1) {
            std::memset(to, *from, n);
        } else {
            for (size_t i = 0; i < n; ++i) to[i] = from[i];
        }
        pos_ += n;
    }
    /// Bytes to reach back into that are not output.
    void preset(const uint8_t* p, size_t n) {
        if (buf_.size() < pos_ + n) buf_.resize(pos_ + n);
        append(p, n);
        given_ = pos_;
    }

    void drain(std::span<uint8_t>& out) {
        const size_t n = std::min(out.size(), pos_ - given_);
        if (n) std::memcpy(out.data(), buf_.data() + given_, n);
        given_ += n;
        out = out.subspan(n);
    }

private:
    std::vector<uint8_t> buf_;
    size_t pos_ = 0, given_ = 0;
    size_t window_ = 0, slack_ = 0, cap_ = 0;
};

}  // namespace brokit::compress
