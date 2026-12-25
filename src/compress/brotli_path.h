#pragma once

// The cheapest way through a block: of all the commands that could write it,
// those that take the fewest bits by the costs given.

#include "compress/brotli_metablock.h"
#include "compress/brotli_words.h"
#include "compress/tree_finder.h"

namespace brokit::compress::brotli {

/// What can be copied at each place of a block, found once for every way
/// through it: matches[first[k], first[k + 1]) and likewise the words.
struct Candidates {
    std::vector<uint32_t> first, firstWord;
    std::vector<Match> matches;
    std::vector<Word> words;

    /// `reach` is the farthest a distance may go from anywhere.
    void search(TreeFinder& finder, const uint8_t* data, uint32_t from, uint32_t end, uint32_t reach, uint32_t depth,
                uint32_t nice, bool words);
};

struct PathTask {
    const uint8_t* data;
    uint32_t from, end, reach;
    uint32_t nice;      // a copy this long is taken whole
    Ring ring;          // the last distances before the block
};
/// The commands, and in `ring` the last distances after them.
std::vector<Command> cheapestPath(const PathTask& task, const Candidates& found, const BlockCosts& costs, Ring& ring);

}  // namespace brokit::compress::brotli
