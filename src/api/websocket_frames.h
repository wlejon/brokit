#pragma once

// A WebSocket client's frames (RFC 6455), with messages compressed as
// RFC 7692 has it when the server agrees: what goes over the connection once
// it is upgraded. It knows nothing of sockets or JavaScript.

#include "compress/stream.h"

#include <cstdint>
#include <memory>
#include <random>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace brokit::api {

class WebSocketFrames {
public:
    enum Opcode : uint8_t { kContinuation = 0, kText = 1, kBinary = 2, kClose = 8, kPing = 9, kPong = 10 };

    struct Received {
        uint8_t opcode;               // never a continuation: messages come whole
        std::vector<uint8_t> data;
    };

    /// What the client's handshake asks for in Sec-WebSocket-Extensions.
    static constexpr const char* kOffer = "permessage-deflate; client_max_window_bits";

    /// Takes the server's answer to it, empty for none. False, with the
    /// reason, for one that was not offered, which ends the connection.
    bool accept(std::string_view extensions, std::string& why);
    bool compresses() const { return on_; }

    /// A message or a control frame, masked and ready to be sent.
    std::vector<uint8_t> frame(Opcode opcode, std::span<const uint8_t> payload);

    /// Takes bytes from the server, appending the messages and control frames
    /// that are complete. False when they break the protocol, with the close
    /// code and the reason; nothing more can be fed then.
    bool feed(std::span<const uint8_t> bytes, std::vector<Received>& out, int& code, std::string& why);

    static constexpr size_t kMostMessage = 256u << 20;

private:
    bool inflate(std::vector<uint8_t>& message, int& code, std::string& why);
    void append(std::vector<uint8_t>& to, uint8_t first, std::span<const uint8_t> payload);

    bool on_ = false, clientKeeps_ = true, serverKeeps_ = true;
    int clientBits_ = 15, serverBits_ = 15;
    std::unique_ptr<compress::Stream> deflate_, inflate_;

    std::vector<uint8_t> held_;        // the beginning of a frame that is not complete
    std::vector<uint8_t> message_;     // the fragments so far
    uint8_t opcode_ = 0;               // of the message they belong to; 0 for none
    bool packed_ = false;              // it is compressed
    std::random_device random_;
};

}  // namespace brokit::api
