# Compression formats and archives, with no JavaScript in it: brokit_api links
# it, and so may a host's own libraries.
add_library(brokit_compress STATIC
    archive.cpp
    brotli_decode.cpp
    brotli_encode.cpp
    brotli_metablock.cpp
    brotli_path.cpp
    brotli_split.cpp
    brotli_tables.cpp
    bzip2_decode.cpp
    bzip2_encode.cpp
    checksums.cpp
    deflate_encode.cpp
    deflate_framing.cpp
    entropy.cpp
    filters.cpp
    inflate.cpp
    lz4.cpp
    lzma2_encode.cpp
    lzma_decode.cpp
    rar5.cpp
    seven_zip.cpp
    stream.cpp
    tar.cpp
    xz.cpp
    zstd_block.cpp
    zstd_decode.cpp
    zstd_encode.cpp
    zstd_optimal.cpp
    zstd_train.cpp
)
target_include_directories(brokit_compress PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/..)
target_compile_features(brokit_compress PUBLIC cxx_std_20)
set_target_properties(brokit_compress PROPERTIES POSITION_INDEPENDENT_CODE ON)
