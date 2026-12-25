#pragma once

#include "compress/stream.h"

namespace brokit::compress {

// The reversible filters that go before LZMA in xz and 7z files. Branch
// filters turn the relative targets of calls and jumps into absolute ones, so
// that calls of one function look alike; these streams turn them back.
enum class Branch { X86, PowerPc, Ia64, Arm, ArmThumb, Sparc, Arm64 };

/// `start` is the address of the first byte.
std::unique_ptr<Stream> makeBranchDecoder(Branch kind, uint32_t start = 0);
/// Each byte is the difference to the one `distance` (1 to 256) before it.
std::unique_ptr<Stream> makeDeltaDecoder(uint32_t distance);

/// 7z's BCJ2, whose x86 calls and jumps lie in streams of their own: joins the
/// four, whole. False when they do not fit together.
bool joinBcj2(std::span<const uint8_t> main, std::span<const uint8_t> calls, std::span<const uint8_t> jumps,
              std::span<const uint8_t> range, size_t size, std::vector<uint8_t>& out);

}  // namespace brokit::compress
