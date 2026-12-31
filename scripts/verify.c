// Each request gets a disposable Wasm instance. Nothing survives a trap.
#include "parse.h"
#include "decode.h"
#include "sim.h"

// Standalone Wasm can return NULL despite ABORTING_MALLOC. omsim assumes
// successful allocation, so fail the whole instance before it can use NULL.
void *__real_malloc(size_t);
void *__real_calloc(size_t, size_t);
void *__real_realloc(void *, size_t);
__attribute__((import_module("env"), import_name("out_of_memory"), noreturn))
void out_of_memory(void);

static void *checked(void *ptr) {
    if (!ptr)
        out_of_memory();
    return ptr;
}
void *__wrap_malloc(size_t n) { return checked(__real_malloc(n)); }
void *__wrap_calloc(size_t n, size_t width) { return checked(__real_calloc(n, width)); }
void *__wrap_realloc(void *ptr, size_t n) { return checked(__real_realloc(ptr, n)); }

const char *verify(unsigned char *puzzle, size_t puzzle_len,
                   unsigned char *solution, size_t solution_len,
                   uint32_t cycle_limit, uint64_t check_limit, uint32_t score[5])
{
    struct puzzle_file *pf = parse_puzzle_byte_string((struct byte_string){puzzle, puzzle_len});
    struct solution_file *sf = parse_solution_byte_string((struct byte_string){solution, solution_len});
    if (!pf || !sf)
        return "invalid puzzle or solution";

    struct solution s = {0};
    struct board b = {.collision_check_limit = check_limit};
    const char *error;
    if (!decode_solution(&s, pf, sf, &error))
        return error;
    if (s.cabinet_violations)
        return "cabinet violations";
    if (s.track_self_overlap)
        return "track self-overlap";

    // Ignore the untrusted saved score, including the area allocation hint.
    initial_setup(&s, &b, 0);
    if (b.overlap)
        return "overlap";

    while (!b.complete && !b.collision && b.cycle < cycle_limit)
        cycle(&s, &b);
    if (b.collision)
        return b.collision_reason;
    if (!b.complete)
        return "solution did not complete within cycle limit";

    score[0] = b.cycle;
    score[1] = solution_file_cost(sf);
    score[2] = used_area(&b);
    score[3] = solution_instructions(&s);
    score[4] = 1;
    for (uint32_t i = 0; i < sf->number_of_parts; ++i) {
        if (sf->parts[i].number_of_track_hexes)
            score[4] = 0;
    }
    return NULL;
}
