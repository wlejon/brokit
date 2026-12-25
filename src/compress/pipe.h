#pragma once

// Streams one after another as one Stream.

#include "compress/stream.h"

#include <utility>

namespace brokit::compress {

class Pipe final : public Stream {
public:
    /// What `first` makes goes through `second`.
    Pipe(std::unique_ptr<Stream> first, std::unique_ptr<Stream> second)
        : first_(std::move(first)), second_(std::move(second)), between_(64 * 1024) {}

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        for (;;) {
            const Status s = second_->run(waiting_, out, over_ ? Op::Finish : Op::Process);
            if (s == Status::Error) return fail(second_->error());
            if (s == Status::OutputFull) return s;
            // (Where the second is satisfied before the first is, the first
            // still goes to its end, so that `in` is left after all of it.)
            if (s == Status::End) {
                if (over_) return s;
                waiting_ = {};
            }
            std::span<uint8_t> room(between_);
            const Status f = first_->run(in, room, op);
            if (f == Status::Error) return fail(first_->error());
            waiting_ = std::span<const uint8_t>(between_).first(between_.size() - room.size());
            if (f == Status::End) {
                over_ = true;
            } else if (waiting_.empty()) {
                return Status::Ok;
            }
        }
    }

private:
    std::unique_ptr<Stream> first_, second_;
    std::vector<uint8_t> between_;
    std::span<const uint8_t> waiting_;
    bool over_ = false;
};

inline std::unique_ptr<Stream> piped(std::unique_ptr<Stream> first, std::unique_ptr<Stream> second) {
    return std::make_unique<Pipe>(std::move(first), std::move(second));
}

}  // namespace brokit::compress
