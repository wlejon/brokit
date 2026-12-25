## ── Compile JS polyfills with bronze AOT at build time ───────────────────
# Each .js file in js/ is compiled directly to an object file (.o) with its
# unique entry symbol and linked into brokit_api.
# On a target brass has no code generator for (BRASS_HOST_BACKEND, decided in
# brass's CMakeLists; x86_64 and AArch64 have one) nothing is compiled and native
# no-op stubs are linked instead; tests/CMakeLists.txt reads the same
# variable to know there is no JavaScript to run there.

if(NOT BRASS_HOST_BACKEND)
    set(BROKIT_COMPILED_JS_OBJECTS "${CMAKE_CURRENT_SOURCE_DIR}/bronze_js_stubs_nobackend.cpp")
    message(STATUS "brokit: api built with the no-op JS entries (brass has no code generator for this target)")
else()
    set(GEN_DIR "${CMAKE_CURRENT_BINARY_DIR}/generated")
    file(MAKE_DIRECTORY "${GEN_DIR}")

    set(BROKIT_GLOBALS "${CMAKE_CURRENT_SOURCE_DIR}/brokit.globals")
    set(BROKIT_COMPILED_JS_OBJECTS "")

    function(bronze_compile_js JS_FILE ENTRY_SYMBOL)
        set(INPUT  "${CMAKE_CURRENT_SOURCE_DIR}/js/${JS_FILE}.js")
        set(OUTPUT "${GEN_DIR}/${JS_FILE}.o")
        add_custom_command(
            OUTPUT  "${OUTPUT}"
            COMMAND $<TARGET_FILE:bronze> build "${INPUT}" --emit-obj --host-globals "${BROKIT_GLOBALS}" --entry-symbol=${ENTRY_SYMBOL} -o "${OUTPUT}"
            DEPENDS bronze "${INPUT}" "${BROKIT_GLOBALS}"
            COMMENT "bronze compile js/${JS_FILE}.js -> ${JS_FILE}.o (${ENTRY_SYMBOL})"
            VERBATIM
        )
        set_source_files_properties("${OUTPUT}" PROPERTIES EXTERNAL_OBJECT TRUE GENERATED TRUE)
        list(APPEND BROKIT_COMPILED_JS_OBJECTS "${OUTPUT}")
        set(BROKIT_COMPILED_JS_OBJECTS "${BROKIT_COMPILED_JS_OBJECTS}" PARENT_SCOPE)
    endfunction()

    bronze_compile_js(abort              bronze_abort_main)
    bronze_compile_js(structuredclone    bronze_structuredclone_main)
    bronze_compile_js(timers             bronze_timers_main)
    bronze_compile_js(console_time       bronze_console_time_main)
    bronze_compile_js(webidl             bronze_webidl_main)
    bronze_compile_js(url_class          bronze_url_class_main)
    bronze_compile_js(url_pattern        bronze_url_pattern_main)
    bronze_compile_js(url                bronze_url_main)
    bronze_compile_js(encoding           bronze_encoding_main)
    bronze_compile_js(treewalker         bronze_treewalker_main)
    bronze_compile_js(blob               bronze_blob_main)
    bronze_compile_js(url_object         bronze_url_object_main)
    bronze_compile_js(path               bronze_path_main)
    bronze_compile_js(readable_stream    bronze_readable_stream_main)
    bronze_compile_js(readable_byte_stream bronze_readable_byte_stream_main)
    bronze_compile_js(stream_pipe        bronze_stream_pipe_main)
    bronze_compile_js(transform_stream   bronze_transform_stream_main)
    bronze_compile_js(fs                 bronze_fs_main)
    bronze_compile_js(child_process      bronze_child_process_main)
    bronze_compile_js(indexeddb          bronze_indexeddb_main)
    bronze_compile_js(indexeddb_store    bronze_indexeddb_store_main)
    bronze_compile_js(writable_stream    bronze_writable_stream_main)
    bronze_compile_js(websocket          bronze_websocket_main)
    bronze_compile_js(eventsource        bronze_eventsource_main)
    bronze_compile_js(formdata           bronze_formdata_main)
    bronze_compile_js(fetch_body         bronze_fetch_body_main)
    bronze_compile_js(fetch_classes      bronze_fetch_classes_main)
    bronze_compile_js(xhr                bronze_xhr_main)
    bronze_compile_js(base64             bronze_base64_main)
    bronze_compile_js(navigator          bronze_navigator_main)
    bronze_compile_js(event_target       bronze_event_target_main)
    bronze_compile_js(message_channel    bronze_message_channel_main)
    bronze_compile_js(fs_watch           bronze_fs_watch_main)
    bronze_compile_js(fetch_helpers      bronze_fetch_helpers_main)
    bronze_compile_js(process            bronze_process_main)
    bronze_compile_js(buffer             bronze_buffer_main)
    bronze_compile_js(events             bronze_events_main)
    bronze_compile_js(util               bronze_util_main)
    bronze_compile_js(compression        bronze_compression_main)
    bronze_compile_js(zlib               bronze_zlib_main)
    bronze_compile_js(net                bronze_net_main)
    bronze_compile_js(dgram              bronze_dgram_main)
    bronze_compile_js(websocket_server   bronze_websocket_server_main)
    bronze_compile_js(http               bronze_http_main)
    bronze_compile_js(sqlite             bronze_sqlite_main)
    bronze_compile_js(crypto_node        bronze_crypto_node_main)
    bronze_compile_js(download           bronze_download_main)
    bronze_compile_js(http_server        bronze_http_server_main)
    bronze_compile_js(http_client        bronze_http_client_main)
    bronze_compile_js(http_serve         bronze_http_serve_main)
    bronze_compile_js(websocket_deflate  bronze_websocket_deflate_main)
    bronze_compile_js(archive            bronze_archive_main)
    # Node's modules, each run when it is first asked for (node_modules.cpp).
    bronze_compile_js(node_modules       bronze_node_modules_main)
    bronze_compile_js(node_stream        bronze_node_stream_main)
    bronze_compile_js(node_stream_writable bronze_node_stream_writable_main)
    bronze_compile_js(node_stream_ops    bronze_node_stream_ops_main)
    bronze_compile_js(node_string_decoder bronze_node_string_decoder_main)
    bronze_compile_js(node_querystring   bronze_node_querystring_main)
    bronze_compile_js(node_inspect       bronze_node_inspect_main)
    bronze_compile_js(node_compare       bronze_node_compare_main)
    bronze_compile_js(node_util          bronze_node_util_main)
    bronze_compile_js(node_events        bronze_node_events_main)
    bronze_compile_js(node_assert        bronze_node_assert_main)
    bronze_compile_js(node_path          bronze_node_path_main)
    bronze_compile_js(node_url           bronze_node_url_main)
    bronze_compile_js(node_async_hooks   bronze_node_async_hooks_main)
    bronze_compile_js(node_diagnostics   bronze_node_diagnostics_main)
    bronze_compile_js(node_perf_hooks    bronze_node_perf_hooks_main)
    bronze_compile_js(node_timers        bronze_node_timers_main)
    bronze_compile_js(node_fs            bronze_node_fs_main)
    bronze_compile_js(node_fs_streams    bronze_node_fs_streams_main)
    bronze_compile_js(node_process       bronze_node_process_main)
    bronze_compile_js(node_process_events bronze_node_process_events_main)
    bronze_compile_js(node_process_more  bronze_node_process_more_main)
    bronze_compile_js(node_net_addresses bronze_node_net_addresses_main)
    bronze_compile_js(node_inspector     bronze_node_inspector_main)
    bronze_compile_js(node_domain        bronze_node_domain_main)
    bronze_compile_js(node_repl          bronze_node_repl_main)
    bronze_compile_js(node_tty           bronze_node_tty_main)
    bronze_compile_js(node_readline      bronze_node_readline_main)
    bronze_compile_js(node_vm            bronze_node_vm_main)
    bronze_compile_js(node_module        bronze_node_module_main)
    bronze_compile_js(node_tls           bronze_node_tls_main)
    bronze_compile_js(node_https         bronze_node_https_main)
    bronze_compile_js(node_dns           bronze_node_dns_main)
    bronze_compile_js(node_worker_threads bronze_node_worker_threads_main)
    bronze_compile_js(node_test_mock     bronze_node_test_mock_main)
    bronze_compile_js(node_test          bronze_node_test_main)
    bronze_compile_js(node_test_run      bronze_node_test_run_main)
    bronze_compile_js(node_dns_servers   bronze_node_dns_servers_main)
    bronze_compile_js(better_sqlite3     bronze_better_sqlite3_main)
    bronze_compile_js(node_callsites     bronze_node_callsites_main)
    bronze_compile_js(node_console       bronze_node_console_main)
    bronze_compile_js(node_punycode      bronze_node_punycode_main)
    bronze_compile_js(node_v8            bronze_node_v8_main)
    bronze_compile_js(node_crypto_keys   bronze_node_crypto_keys_main)
    bronze_compile_js(node_crypto_cipher bronze_node_crypto_cipher_main)
    bronze_compile_js(node_x509          bronze_node_x509_main)
    bronze_compile_js(node_ipc           bronze_node_ipc_main)
    bronze_compile_js(node_cluster       bronze_node_cluster_main)
    bronze_compile_js(node_tls_server    bronze_node_tls_server_main)
    bronze_compile_js(node_https_server  bronze_node_https_server_main)
    bronze_compile_js(node_hpack         bronze_node_hpack_main)
    bronze_compile_js(node_http2_session bronze_node_http2_session_main)
    bronze_compile_js(node_http2_stream  bronze_node_http2_stream_main)
    bronze_compile_js(node_http2         bronze_node_http2_main)
    # brokit.mail and brokit.calendar, loaded the same way.
    foreach(_js mail_bytes mail_header mail_mime mail_text mail_build mail_wire mail_imap_data mail_imap
                mail_smtp mail_pop3 mail_http mail_jmap mail_files calendar_text calendar_zone
                calendar_rrule calendar_events calendar_meet calendar_vcard calendar_dav)
        bronze_compile_js(${_js} bronze_${_js}_main)
    endforeach()
endif()

## ── Library ──────────────────────────────────────────────────────────────────

set(BROKIT_API_SOURCES
    host_proxy.cpp
    api.cpp
    require.cpp
    access_policy.cpp
    console.cpp
    timers.cpp
    url.cpp
    url_parser.cpp
    idna.cpp
    text_codec.cpp
    crypto.cpp
    crypto_asym_der.cpp
    crypto_asym_bcrypt.cpp
    crypto_asym_openssl.cpp
    crypto_subtle_args.cpp
    crypto_subtle_key.cpp
    crypto_subtle_methods.cpp
    crypto_subtle_kdf.cpp
    crypto_cipher.cpp
    crypto_keys.cpp
    crypto_hash.cpp
    download.cpp
    download_core.cpp
    encoding.cpp
    treewalker.cpp
    abort.cpp
    structuredclone.cpp
    blob.cpp
    url_object.cpp
    process.cpp
    os.cpp
    path.cpp
    storage.cpp
    indexeddb.cpp
    indexeddb_codec.cpp
    indexeddb_js.cpp
    indexeddb_turns.cpp
    readable_stream.cpp
    fetch.cpp
    fetch_response.cpp
    fs.cpp
    fs_fd.cpp
    fs_async.cpp
    fs_nofollow.cpp
    fs_watch.cpp
    fs_watch_linux.cpp
    fs_watch_macos.cpp
    fs_watch_windows.cpp
    child_process.cpp
    child_process_spawn.cpp
    child_process_start.cpp
    writable_stream.cpp
    websocket.cpp
    websocket_frames.cpp
    websocket_js.cpp
    eventsource.cpp
    formdata.cpp
    fetch_classes.cpp
    xhr.cpp
    base64.cpp
    navigator.cpp
    event_target.cpp
    message_channel.cpp
    buffer.cpp
    events.cpp
    util.cpp
    compression.cpp
    zlib.cpp
    archive_js.cpp
    net.cpp
    net_connect.cpp
    net_udp.cpp
    net_wait.cpp
    net_js.cpp
    websocket_server_js.cpp
    http.cpp
    http_js.cpp
    sqlite.cpp
    sqlite_statement.cpp
    sqlite_function.cpp
    sqlite_backup.cpp
    sqlite_js.cpp
    async_context.cpp
    node_modules.cpp
    node_fs.cpp
    node_process.cpp
    process_events.cpp
    node_vm.cpp
    vm_deadline.cpp
    node_tls.cpp
    node_dns.cpp
    ipc_channel.cpp
    tls_session_js.cpp
    tls_session_openssl.cpp
    tls_session_schannel.cpp
    calendar_zone.cpp
)

option(BROKIT_ENABLE_IMAGE "Build bro.image typed-array kernels" ON)
if(BROKIT_ENABLE_IMAGE)
    list(APPEND BROKIT_API_SOURCES image.cpp)
    # broimage and the bromath headers it needs resolve through
    # cmake/bro_deps.cmake like every repo in the bro ecosystem: an existing
    # target (bro adds both first, and its choice wins); otherwise the ../<name>
    # working tree beside the top-level project; otherwise the head of its
    # main, fetched at configure. bromath first so broimage finds the target.
    #
    # brokit's image glue uses only broimage's host-pointer kernels, so the
    # brotensor adapter is off unless the surrounding build already chose.
    if(NOT DEFINED BROIMAGE_WITH_TENSOR)
        set(BROIMAGE_WITH_TENSOR OFF CACHE BOOL
            "Build the brotensor adapter (image preprocessing to/from tensors)")
    endif()
    bro_dependency(bromath GITHUB wlejon/bromath TARGET bromath::bromath)
    bro_dependency(broimage GITHUB wlejon/broimage)
endif()

add_library(brokit_api STATIC
    ${BROKIT_API_SOURCES}
    ${BROKIT_COMPILED_JS_OBJECTS}
)
target_include_directories(brokit_api PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/..)
target_link_libraries(brokit_api PUBLIC brokit_runtime)
target_link_libraries(brokit_api PUBLIC libcurl_static)
target_link_libraries(brokit_api PUBLIC sqlite3)
target_link_libraries(brokit_api PRIVATE brokit_compress)
target_link_libraries(brokit_api PRIVATE llhttp)
target_link_libraries(brokit_api PUBLIC bronze::runtime_shared)

if(BROKIT_ENABLE_IMAGE)
    target_compile_definitions(brokit_api PUBLIC BROKIT_HAS_IMAGE)
    target_link_libraries(brokit_api PRIVATE broimage::broimage)
endif()

# fs.watch — native filesystem watcher uses one OS thread per watcher.
find_package(Threads REQUIRED)
target_link_libraries(brokit_api PUBLIC Threads::Threads)
# net.cpp — raw TCP/UDP sockets need Winsock on Windows.
if(WIN32)
    target_link_libraries(brokit_api PUBLIC ws2_32)
else()
    find_package(OpenSSL REQUIRED)
    target_link_libraries(brokit_api PUBLIC OpenSSL::SSL OpenSSL::Crypto)
    # node_dns.cpp: res_query and dn_expand (glibc 2.34 and later have them in
    # libc and keep an empty libresolv).
    target_link_libraries(brokit_api PUBLIC resolv)
endif()
if(APPLE)
    target_link_libraries(brokit_api PUBLIC "-framework CoreServices" "-framework CoreFoundation")
endif()
