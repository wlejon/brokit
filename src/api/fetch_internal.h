#pragma once

// Shared between fetch.cpp (the driver: request state, curl, streams, abort,
// tick, fetch()) and fetch_response.cpp (Response construction, and the
// responses for the local schemes — file paths, data: and blob: URLs).

#include "embed/embed.h"

#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <vector>

namespace brokit::api {

// A Response (fetch_helpers.js makes it): `headers` are "name: value" lines,
// and the body is `bytes`, or what the stream `streamId` still receives, or
// none.
bronze::Value buildResponse(int status, const std::string& statusText, const std::string& url,
                            const std::vector<std::string>& headers,
                            std::optional<std::span<const uint8_t>> bytes, int streamId = -1);

bool isHttpUrl(const std::string& url);
bool isDataUrl(const std::string& url);
bool isBlobUrl(const std::string& url);
bool isFileUrl(const std::string& url);

// The local path a file: URL names, percent-decoded ("file:///C:/x" is
// "C:/x" on Windows, "file:///etc/x" is "/etc/x").
std::string fileUrlToPath(const std::string& url);

// A local fetch target resolved against the prefix mounts and the base paths.
std::string resolveLocalPath(const std::string& url);

// Responses for the local schemes, already built and bodied.
bronze::Value buildDataUrlResponse(const std::string& url);
// `found` is false for a URL that was never minted or has been revoked.
bronze::Value buildBlobUrlResponse(const std::string& url, bool* found);
bronze::Value buildFileResponse(const std::string& url, const std::string& resolvedPath);
// The same of bytes already read; without `bytes`, the 404 of a missing file.
bronze::Value buildFileResponse(const std::string& url, const std::string& resolvedPath,
                                std::optional<std::span<const uint8_t>> bytes);
constexpr std::int64_t kMaxFileResponseBytes = 256 * 1024 * 1024;

// Per-thread mount/base-path cleanup (called by clearThreadMounts).
void clearFetchBasePaths();
void clearFetchUrlMounts();

} // namespace brokit::api
