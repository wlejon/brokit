// Entry stubs for the Bronze-compiled JS polyfills, linked only on a target
// brass has no code generator for (BRASS_HOST_BACKEND OFF; x86_64 and AArch64,
// Apple Silicon included, compile the polyfills natively and never use this
// file). They satisfy the static entry points required by brokit_api and fall
// back to evaluating the polyfill scripts dynamically, so the runtime
// polyfills still initialize instead of becoming inert no-ops.

#include "embed/embed.h"
#include "eval/eval.h"

#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>

namespace fs = std::filesystem;

namespace bronze::embed {
#ifndef BRONZE_EMBED_EVALSCRIPT_INLINE_DEFINED
#define BRONZE_EMBED_EVALSCRIPT_INLINE_DEFINED
inline CallResult evalScript(std::string_view source, const eval::EvalOptions& options = {}) {
    return eval::evalScript(source, options);
}
#endif
} // namespace bronze::embed

namespace {

static bool evaluatePolyfill(const char* name) {
    const std::string filename = std::string(name) + ".js";
    std::vector<fs::path> candidates = {
        fs::path("src/api/js") / filename,
        fs::path("js") / filename,
        fs::path(__FILE__).parent_path() / "js" / filename,
    };
    if (const char* env = std::getenv("BROKIT_JS_DIR")) {
        candidates.insert(candidates.begin(), fs::path(env) / filename);
    }

    for (const auto& path : candidates) {
        std::error_code ec;
        if (fs::exists(path, ec)) {
            std::ifstream file(path, std::ios::in | std::ios::binary);
            if (file) {
                std::ostringstream ss;
                ss << file.rdbuf();
                std::string code = ss.str();
                bronze::eval::EvalOptions opts;
                opts.filename = filename;
                bronze::embed::CallResult res = bronze::embed::evalScript(code, opts);
                return !res.thrown;
            }
        }
    }
    return false;
}

} // namespace

extern "C" {
void bronze_abort_main() { evaluatePolyfill("abort"); }
void bronze_structuredclone_main() { evaluatePolyfill("structuredclone"); }
void bronze_timers_main() { evaluatePolyfill("timers"); }
void bronze_console_time_main() { evaluatePolyfill("console_time"); }
void bronze_webidl_main() { evaluatePolyfill("webidl"); }
void bronze_url_class_main() { evaluatePolyfill("url_class"); }
void bronze_url_pattern_main() { evaluatePolyfill("url_pattern"); }
void bronze_url_main() { evaluatePolyfill("url"); }
void bronze_encoding_main() { evaluatePolyfill("encoding"); }
void bronze_treewalker_main() { evaluatePolyfill("treewalker"); }
void bronze_blob_main() { evaluatePolyfill("blob"); }
void bronze_url_object_main() { evaluatePolyfill("url_object"); }
void bronze_path_main() { evaluatePolyfill("path"); }
void bronze_readable_stream_main() { evaluatePolyfill("readable_stream"); }
void bronze_readable_byte_stream_main() { evaluatePolyfill("readable_byte_stream"); }
void bronze_stream_pipe_main() { evaluatePolyfill("stream_pipe"); }
void bronze_transform_stream_main() { evaluatePolyfill("transform_stream"); }
void bronze_fs_main() { evaluatePolyfill("fs"); }
void bronze_child_process_main() { evaluatePolyfill("child_process"); }
void bronze_indexeddb_main() { evaluatePolyfill("indexeddb"); }
void bronze_indexeddb_store_main() { evaluatePolyfill("indexeddb_store"); }
void bronze_writable_stream_main() { evaluatePolyfill("writable_stream"); }
void bronze_websocket_main() { evaluatePolyfill("websocket"); }
void bronze_eventsource_main() { evaluatePolyfill("eventsource"); }
void bronze_formdata_main() { evaluatePolyfill("formdata"); }
void bronze_fetch_body_main() { evaluatePolyfill("fetch_body"); }
void bronze_fetch_classes_main() { evaluatePolyfill("fetch_classes"); }
void bronze_xhr_main() { evaluatePolyfill("xhr"); }
void bronze_base64_main() { evaluatePolyfill("base64"); }
void bronze_navigator_main() { evaluatePolyfill("navigator"); }
void bronze_event_target_main() { evaluatePolyfill("event_target"); }
void bronze_message_channel_main() { evaluatePolyfill("message_channel"); }
void bronze_fs_watch_main() { evaluatePolyfill("fs_watch"); }
void bronze_fetch_helpers_main() { evaluatePolyfill("fetch_helpers"); }
void bronze_process_main() { evaluatePolyfill("process"); }
void bronze_buffer_main() { evaluatePolyfill("buffer"); }
void bronze_events_main() { evaluatePolyfill("events"); }
void bronze_util_main() { evaluatePolyfill("util"); }
void bronze_compression_main() { evaluatePolyfill("compression"); }
void bronze_zlib_main() { evaluatePolyfill("zlib"); }
void bronze_net_main(){ evaluatePolyfill("net"); }
void bronze_dgram_main() { evaluatePolyfill("dgram"); }
void bronze_websocket_server_main() { evaluatePolyfill("websocket_server"); }
void bronze_http_main() { evaluatePolyfill("http"); }
void bronze_sqlite_main() { evaluatePolyfill("sqlite"); }
void bronze_crypto_node_main() { evaluatePolyfill("crypto_node"); }
void bronze_node_crypto_keys_main() { evaluatePolyfill("node_crypto_keys"); }
void bronze_node_crypto_cipher_main() { evaluatePolyfill("node_crypto_cipher"); }
void bronze_node_x509_main() { evaluatePolyfill("node_x509"); }
void bronze_download_main() { evaluatePolyfill("download"); }
void bronze_http_server_main() { evaluatePolyfill("http_server"); }
void bronze_http_client_main() { evaluatePolyfill("http_client"); }
void bronze_http_serve_main() { evaluatePolyfill("http_serve"); }
void bronze_websocket_deflate_main() { evaluatePolyfill("websocket_deflate"); }
void bronze_archive_main() { evaluatePolyfill("archive"); }
void bronze_node_modules_main() { evaluatePolyfill("node_modules"); }
void bronze_node_stream_main() { evaluatePolyfill("node_stream"); }
void bronze_node_stream_writable_main() { evaluatePolyfill("node_stream_writable"); }
void bronze_node_stream_ops_main() { evaluatePolyfill("node_stream_ops"); }
void bronze_node_string_decoder_main() { evaluatePolyfill("node_string_decoder"); }
void bronze_node_querystring_main() { evaluatePolyfill("node_querystring"); }
void bronze_node_inspect_main() { evaluatePolyfill("node_inspect"); }
void bronze_node_compare_main() { evaluatePolyfill("node_compare"); }
void bronze_node_util_main() { evaluatePolyfill("node_util"); }
void bronze_node_events_main() { evaluatePolyfill("node_events"); }
void bronze_node_assert_main() { evaluatePolyfill("node_assert"); }
void bronze_node_path_main() { evaluatePolyfill("node_path"); }
void bronze_node_url_main() { evaluatePolyfill("node_url"); }
void bronze_node_async_hooks_main() { evaluatePolyfill("node_async_hooks"); }
void bronze_node_diagnostics_main() { evaluatePolyfill("node_diagnostics"); }
void bronze_node_perf_hooks_main() { evaluatePolyfill("node_perf_hooks"); }
void bronze_node_timers_main() { evaluatePolyfill("node_timers"); }
void bronze_node_fs_main() { evaluatePolyfill("node_fs"); }
void bronze_node_fs_streams_main() { evaluatePolyfill("node_fs_streams"); }
void bronze_node_process_main() { evaluatePolyfill("node_process"); }
void bronze_node_process_events_main() { evaluatePolyfill("node_process_events"); }
void bronze_node_process_more_main() { evaluatePolyfill("node_process_more"); }
void bronze_node_net_addresses_main() { evaluatePolyfill("node_net_addresses"); }
void bronze_node_inspector_main() { evaluatePolyfill("node_inspector"); }
void bronze_node_domain_main() { evaluatePolyfill("node_domain"); }
void bronze_node_repl_main() { evaluatePolyfill("node_repl"); }
void bronze_node_tty_main() { evaluatePolyfill("node_tty"); }
void bronze_node_readline_main() { evaluatePolyfill("node_readline"); }
void bronze_node_vm_main() { evaluatePolyfill("node_vm"); }
void bronze_node_module_main() { evaluatePolyfill("node_module"); }
void bronze_node_tls_main() { evaluatePolyfill("node_tls"); }
void bronze_node_https_main() { evaluatePolyfill("node_https"); }
void bronze_node_dns_main() { evaluatePolyfill("node_dns"); }
void bronze_node_worker_threads_main() { evaluatePolyfill("node_worker_threads"); }
void bronze_node_test_mock_main() { evaluatePolyfill("node_test_mock"); }
void bronze_node_test_main() { evaluatePolyfill("node_test"); }
void bronze_node_test_run_main() { evaluatePolyfill("node_test_run"); }
void bronze_node_dns_servers_main() { evaluatePolyfill("node_dns_servers"); }
void bronze_better_sqlite3_main() { evaluatePolyfill("better_sqlite3"); }
void bronze_node_callsites_main() { evaluatePolyfill("node_callsites"); }
void bronze_node_console_main() { evaluatePolyfill("node_console"); }
void bronze_node_punycode_main() { evaluatePolyfill("node_punycode"); }
void bronze_node_v8_main() { evaluatePolyfill("node_v8"); }
void bronze_node_ipc_main() { evaluatePolyfill("node_ipc"); }
void bronze_node_cluster_main() { evaluatePolyfill("node_cluster"); }
void bronze_node_tls_server_main() { evaluatePolyfill("node_tls_server"); }
void bronze_node_https_server_main() { evaluatePolyfill("node_https_server"); }
void bronze_node_hpack_main() { evaluatePolyfill("node_hpack"); }
void bronze_node_http2_session_main() { evaluatePolyfill("node_http2_session"); }
void bronze_node_http2_stream_main() { evaluatePolyfill("node_http2_stream"); }
void bronze_node_http2_main() { evaluatePolyfill("node_http2"); }
void bronze_mail_bytes_main() { evaluatePolyfill("mail_bytes"); }
void bronze_mail_header_main() { evaluatePolyfill("mail_header"); }
void bronze_mail_mime_main() { evaluatePolyfill("mail_mime"); }
void bronze_mail_text_main() { evaluatePolyfill("mail_text"); }
void bronze_mail_build_main() { evaluatePolyfill("mail_build"); }
void bronze_mail_wire_main() { evaluatePolyfill("mail_wire"); }
void bronze_mail_imap_data_main() { evaluatePolyfill("mail_imap_data"); }
void bronze_mail_imap_main() { evaluatePolyfill("mail_imap"); }
void bronze_mail_smtp_main() { evaluatePolyfill("mail_smtp"); }
void bronze_mail_pop3_main() { evaluatePolyfill("mail_pop3"); }
void bronze_mail_http_main() { evaluatePolyfill("mail_http"); }
void bronze_mail_jmap_main() { evaluatePolyfill("mail_jmap"); }
void bronze_mail_files_main() { evaluatePolyfill("mail_files"); }
void bronze_calendar_text_main() { evaluatePolyfill("calendar_text"); }
void bronze_calendar_zone_main() { evaluatePolyfill("calendar_zone"); }
void bronze_calendar_rrule_main() { evaluatePolyfill("calendar_rrule"); }
void bronze_calendar_events_main() { evaluatePolyfill("calendar_events"); }
void bronze_calendar_meet_main() { evaluatePolyfill("calendar_meet"); }
void bronze_calendar_vcard_main() { evaluatePolyfill("calendar_vcard"); }
void bronze_calendar_dav_main() { evaluatePolyfill("calendar_dav"); }
}
