#include "api/websocket_frames.h"

#include <algorithm>
#include <array>

namespace brokit::api {

namespace cz = brokit::compress;

namespace {

// Each compressed message ends in these, which are not sent.
constexpr std::array<uint8_t, 4> kTail{0, 0, 0xFF, 0xFF};
constexpr size_t kWorthwhile = 64;   // bytes; shorter messages go as they are

std::string_view trimmed(std::string_view s) {
    const size_t from = s.find_first_not_of(" \t");
    if (from == std::string_view::npos) return {};
    return s.substr(from, s.find_last_not_of(" \t") - from + 1);
}

// The part of `s` before the next `mark`, which goes with it.
std::string_view next(std::string_view& s, char mark) {
    const size_t at = std::min(s.find(mark), s.size());
    const std::string_view part = trimmed(s.substr(0, at));
    s.remove_prefix(std::min(at + 1, s.size()));
    return part;
}

std::string lower(std::string_view s) {
    std::string out(s);
    for (char& c : out) if (c >= 'A' && c <= 'Z') c = char(c + 32);
    return out;
}

}  // namespace

bool WebSocketFrames::accept(std::string_view extensions, std::string& why) {
    const auto refuse = [&](std::string reason) {
        why = std::move(reason);
        return false;
    };
    extensions = trimmed(extensions);
    if (extensions.empty()) return true;
    std::string_view rest = extensions;
    if (lower(next(rest, ';')) != "permessage-deflate" || extensions.find(',') != std::string_view::npos) {
        return refuse("the server answered with an extension that was not asked for");
    }
    std::vector<std::string> seen;
    while (!trimmed(rest).empty()) {
        std::string_view value = next(rest, ';');
        const std::string name = lower(next(value, '='));
        value = trimmed(value);
        if (value.size() >= 2 && value.front() == '"' && value.back() == '"') value = value.substr(1, value.size() - 2);
        if (std::find(seen.begin(), seen.end(), name) != seen.end()) return refuse("the server's extension says something twice");
        seen.push_back(name);
        if (name == "server_no_context_takeover" && value.empty()) {
            serverKeeps_ = false;
        } else if (name == "client_no_context_takeover" && value.empty()) {
            clientKeeps_ = false;
        } else if (name == "server_max_window_bits" || name == "client_max_window_bits") {
            int bits = 0;
            for (char c : value) bits = c >= '0' && c <= '9' && bits < 100 ? bits * 10 + (c - '0') : 100;
            if (bits < 8 || bits > 15 || value.front() == '0') return refuse("the server's extension has a window of no such size");
            (name[0] == 's' ? serverBits_ : clientBits_) = bits;
        } else {
            return refuse("the server's extension has a parameter that is not known");
        }
    }
    // (A window of 256 bytes is one DEFLATE's writers do not keep to: then
    // messages are sent as they are, which is always allowed.)
    on_ = true;
    return true;
}

void WebSocketFrames::append(std::vector<uint8_t>& to, uint8_t first, std::span<const uint8_t> payload) {
    const uint64_t n = payload.size();
    to.reserve(to.size() + size_t(n) + 14);
    to.push_back(uint8_t(0x80 | first));
    if (n < 126) {
        to.push_back(uint8_t(0x80 | n));
    } else if (n < 65536) {
        to.push_back(0x80 | 126);
        for (int k = 1; k >= 0; --k) to.push_back(uint8_t(n >> (8 * k)));
    } else {
        to.push_back(0x80 | 127);
        for (int k = 7; k >= 0; --k) to.push_back(uint8_t(n >> (8 * k)));
    }
    const uint32_t mask = random_();
    std::array<uint8_t, 4> m;
    for (size_t k = 0; k < 4; ++k) to.push_back(m[k] = uint8_t(mask >> (8 * k)));
    const size_t at = to.size();
    to.insert(to.end(), payload.begin(), payload.end());
    for (size_t k = 0; k < payload.size(); ++k) to[at + k] ^= m[k & 3];
}

std::vector<uint8_t> WebSocketFrames::frame(Opcode opcode, std::span<const uint8_t> payload) {
    std::vector<uint8_t> out;
    if (on_ && clientBits_ > 8 && (opcode == kText || opcode == kBinary) && payload.size() >= kWorthwhile) {
        if (!deflate_ || !clientKeeps_) {
            cz::EncoderOptions o;
            o.windowBits = clientBits_;
            deflate_ = cz::makeEncoder(cz::Format::Raw, o);
        }
        std::vector<uint8_t> packed;
        std::span<const uint8_t> in = payload;
        if (cz::pump(*deflate_, in, cz::Op::Flush, packed, SIZE_MAX) == cz::Status::Ok && packed.size() >= kTail.size() &&
            std::equal(kTail.begin(), kTail.end(), packed.end() - std::ptrdiff_t(kTail.size()))) {
            packed.resize(packed.size() - kTail.size());
            // (Once it went through the compressor it has to be sent that way,
            // smaller or not, where the next message may refer to it.)
            if (clientKeeps_ || packed.size() < payload.size()) {
                append(out, uint8_t(0x40 | opcode), packed);
                return out;
            }
        }
        deflate_.reset();
    }
    append(out, opcode, payload);
    return out;
}

bool WebSocketFrames::inflate(std::vector<uint8_t>& message, int& code, std::string& why) {
    if (!inflate_ || !serverKeeps_) {
        cz::DecoderOptions o;
        o.maxWindowBits = serverBits_;
        inflate_ = cz::makeDecoder(cz::Format::Raw, o);
    }
    std::vector<uint8_t> plain;
    for (const std::span<const uint8_t> part : {std::span<const uint8_t>(message), std::span<const uint8_t>(kTail)}) {
        std::span<const uint8_t> in = part;
        const cz::Status s = cz::pump(*inflate_, in, cz::Op::Process, plain, kMostMessage);
        if (s == cz::Status::Error) {
            const bool large = inflate_->error().empty();
            code = large ? 1009 : 1007;
            why = large ? "the message is too large" : "the message's compression is damaged";
            return false;
        }
        if (s == cz::Status::End) {   // (a last block, after which nothing is remembered)
            inflate_.reset();
            break;
        }
    }
    message = std::move(plain);
    return true;
}

bool WebSocketFrames::feed(std::span<const uint8_t> bytes, std::vector<Received>& out, int& code, std::string& why) {
    const auto refuse = [&](int c, const char* reason) {
        code = c;
        why = reason;
        return false;
    };
    // What was held and what came lie in one piece only where a frame spans both.
    if (!held_.empty()) {
        held_.insert(held_.end(), bytes.begin(), bytes.end());
        bytes = held_;
    }
    size_t at = 0;
    for (;;) {
        const std::span<const uint8_t> b = bytes.subspan(at);
        if (b.size() < 2) break;
        const bool last = b[0] & 0x80, packed = b[0] & 0x40;
        const uint8_t opcode = b[0] & 15;
        const bool control = opcode >= 8;
        if (b[0] & 0x30 || (packed && (!on_ || control || opcode == kContinuation))) {
            return refuse(1002, "a frame has bits set that mean nothing");
        }
        if (b[1] & 0x80) return refuse(1002, "a frame from the server is masked");
        uint64_t size = b[1] & 127;
        size_t head = 2;
        if (size >= 126) {
            const size_t more = size == 126 ? 2 : 8;
            if (b.size() < 2 + more) break;
            size = 0;
            for (size_t k = 0; k < more; ++k) size = size << 8 | b[2 + k];
            head += more;
        }
        if (control && (!last || size > 125)) return refuse(1002, "a control frame is too long or in parts");
        if (size > kMostMessage - message_.size()) return refuse(1009, "the message is too large");
        if (b.size() - head < size) break;
        const std::span<const uint8_t> payload = b.subspan(head, size_t(size));
        at += head + size_t(size);
        if (control) {
            if (opcode > kPong) return refuse(1002, "a frame is of a kind that is not known");
            out.push_back({opcode, {payload.begin(), payload.end()}});
            continue;
        }
        if (opcode > kBinary) return refuse(1002, "a frame is of a kind that is not known");
        if ((opcode == kContinuation) != (opcode_ != 0)) return refuse(1002, "a message's parts are out of order");
        if (opcode) {
            opcode_ = opcode;
            packed_ = packed;
        }
        message_.insert(message_.end(), payload.begin(), payload.end());
        if (!last) continue;
        if (packed_ && !inflate(message_, code, why)) return false;
        out.push_back({opcode_, std::move(message_)});
        message_ = {};
        opcode_ = 0;
    }
    if (!held_.empty()) {
        held_.erase(held_.begin(), held_.begin() + std::ptrdiff_t(at));
    } else {
        held_.assign(bytes.begin() + std::ptrdiff_t(at), bytes.end());
    }
    return true;
}

}  // namespace brokit::api
