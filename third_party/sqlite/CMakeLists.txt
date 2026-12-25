add_library(sqlite3 STATIC sqlite3.c)
target_include_directories(sqlite3 PUBLIC ${CMAKE_CURRENT_SOURCE_DIR})

# Recommended defines for embedded use
target_compile_definitions(sqlite3 PRIVATE
    SQLITE_THREADSAFE=2        # Workers have connections of their own; one is never used from two threads
    SQLITE_OMIT_LOAD_EXTENSION # No dynamic extension loading
    SQLITE_OMIT_TCL_VARIABLE   # No Tcl
    SQLITE_DQS=0               # Strict double-quote semantics
    SQLITE_ENABLE_FTS5         # Full-text search
    SQLITE_ENABLE_COLUMN_METADATA # Which table a result's column is from
    SQLITE_ENABLE_MATH_FUNCTIONS  # sin(), log() and the like, as Node's build has
    SQLITE_ENABLE_RTREE        # Spatial index
)

# Suppress warnings in third-party code
if(MSVC)
    target_compile_options(sqlite3 PRIVATE /W0)
else()
    target_compile_options(sqlite3 PRIVATE -w)
endif()
