#pragma once

// What both encoders need of information theory: bits written lowest first,
// how many bits a histogram costs, and prefix codes no longer than a limit.

#include <cstddef>
#include <cstdint>
#include <span>
#include <vector>

namespace brokit::compress {

class BitWriter {
public:
    explicit BitWriter(std::vector<uint8_t>& out) : out_(out) {}
    /// At most 32 bits at once.
    void put(uint32_t value, uint32_t bits) {
        hold_ |= uint64_t(value) << count_;
        count_ += bits;
        while (count_ >= 8) {
            out_.push_back(uint8_t(hold_));
            hold_ >>= 8;
            count_ -= 8;
        }
    }
    void align() {
        if (count_) put(0, 8 - count_);
    }
    size_t bytes() const { return out_.size(); }

    struct Mark {
        size_t size;
        uint64_t hold;
        uint32_t count;
    };
    Mark mark() const { return {out_.size(), hold_, count_}; }
    void rewind(const Mark& m) {
        out_.resize(m.size);
        hold_ = m.hold;
        count_ = m.count;
    }
    std::vector<uint8_t>& out() { return out_; }

private:
    std::vector<uint8_t>& out_;
    uint64_t hold_ = 0;
    uint32_t count_ = 0;
};

/// n * log2(n), and 0 of 0.
double nLog2(uint32_t n);

/// Bits of the symbols counted here when each costs what its share says.
double entropyBits(std::span<const uint32_t> counts);

/// Lengths of an optimal prefix code none of whose codes is longer than
/// `limit`; 0 for a symbol that is never used, and 1 for one alone.
void prefixLengths(std::span<const uint32_t> counts, uint32_t limit, uint8_t* lengths);

/// Evens out counts that are nearly alike, so that the code's lengths come in
/// longer runs, which are cheaper to write. A symbol that is used stays so.
void smoothForRuns(std::span<uint32_t> counts);

/// The canonical code with these lengths (at most 16), bits reversed (for a reader of lowest bits first).
void prefixCodes(std::span<const uint8_t> lengths, uint16_t* codes);

}  // namespace brokit::compress
