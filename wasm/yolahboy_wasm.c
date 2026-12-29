#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <emscripten/emscripten.h>

#include "../core/global_definitions.h"
#include "../core/emulator.h"
#include "../core/mmu/mmu.h"
#include "../core/mmu/cartridge.h"
#include "../core/gpu/gpu.h"
#include "../core/apu/apu.h"
#include "../core/cpu/operation_definitions.h"

#define WASM_APU_BUFFER_FRAMES 4096
#define WASM_MAX_AUDIO_FRAMES  8192
#define TILES_FB_WIDTH         (TILES_X * TILE_WIDTH)   // 128
#define TILES_FB_HEIGHT        (TILES_Y * TILE_HEIGHT)  // 192

static Emulator g_emu;
static bool g_initialized = false;
static int g_sample_rate = 48000;
static int g_cycle_carry = 0;

static uint32_t g_rgba_fb[SCREEN_WIDTH * SCREEN_HEIGHT];
static uint32_t g_tiles_rgba_fb[TILES_FB_WIDTH * TILES_FB_HEIGHT];
static float g_frame_audio[WASM_MAX_AUDIO_FRAMES * 2];
static int g_frame_audio_frames = 0;

static uint8_t* g_rom_copy = NULL;
static size_t g_rom_copy_size = 0;
static uint8_t g_bootrom_copy[0x100];
static bool g_has_bootrom = false;
static char g_title[17];

// Debugger state
static uint8_t g_breakpoints[0x10000];
static int g_breakpoint_count = 0;
static bool g_hit_breakpoint = false;
static uint8_t g_mem_snapshot[0x10000];
static uint32_t g_debug_state[40];
static char g_disasm_buf[64];

// Default palette matches yolahboy-core (0xRRGGBBAA)
static uint32_t g_palette[4] = {
	WHITE,
	LIGHT,
	DARK,
	BLACK
};

static inline uint32_t rgba8888_to_abgr8888(uint32_t px) {
	uint32_t r = (px >> 24) & 0xFFu;
	uint32_t g = (px >> 16) & 0xFFu;
	uint32_t b = (px >> 8) & 0xFFu;
	uint32_t a = px & 0xFFu;
	return r | (g << 8) | (b << 16) | (a << 24);
}

static uint32_t remap_pixel(uint32_t px) {
	if (px == WHITE) return rgba8888_to_abgr8888(g_palette[0]);
	if (px == LIGHT) return rgba8888_to_abgr8888(g_palette[1]);
	if (px == DARK)  return rgba8888_to_abgr8888(g_palette[2]);
	if (px == BLACK) return rgba8888_to_abgr8888(g_palette[3]);
	return rgba8888_to_abgr8888(px);
}

static void append_audio_frames(const float* src, int num_frames) {
	if (src == NULL || num_frames <= 0) {
		return;
	}
	int space = WASM_MAX_AUDIO_FRAMES - g_frame_audio_frames;
	if (space <= 0) {
		return;
	}
	int to_copy = (num_frames < space) ? num_frames : space;
	memcpy(&g_frame_audio[g_frame_audio_frames * 2], src, (size_t)to_copy * 2 * sizeof(float));
	g_frame_audio_frames += to_copy;
}

static void extract_title(void) {
	memset(g_title, 0, sizeof(g_title));
	if (g_emu.mmu.cartridge.rom != NULL && g_emu.mmu.cartridge.rom_size >= 0x144) {
		for (int i = 0; i < 16; ++i) {
			u8 ch = g_emu.mmu.cartridge.rom[TITLE + i];
			if (ch == 0) break;
			g_title[i] = (ch >= 0x20 && ch <= 0x7E) ? (char)ch : ' ';
		}
		g_title[16] = '\0';
	}
}

EMSCRIPTEN_KEEPALIVE
uint8_t* yb_alloc(int size) {
	if (size <= 0) return NULL;
	return (uint8_t*)malloc((size_t)size);
}

EMSCRIPTEN_KEEPALIVE
void yb_free(void* ptr) {
	if (ptr != NULL) {
		free(ptr);
	}
}

EMSCRIPTEN_KEEPALIVE
int yb_init(int sample_rate) {
	if (g_initialized) {
		destroy_emulator(&g_emu);
		g_initialized = false;
	}
	g_sample_rate = (sample_rate > 0) ? sample_rate : 48000;
	if (init_emulator(&g_emu, g_sample_rate, WASM_APU_BUFFER_FRAMES) < 0) {
		return -1;
	}
	g_initialized = true;
	g_frame_audio_frames = 0;
	g_cycle_carry = 0;
	g_hit_breakpoint = false;
	memset(g_rgba_fb, 0, sizeof(g_rgba_fb));
	memset(g_tiles_rgba_fb, 0, sizeof(g_tiles_rgba_fb));
	return 0;
}

EMSCRIPTEN_KEEPALIVE
void yb_destroy(void) {
	if (g_initialized) {
		destroy_emulator(&g_emu);
		g_initialized = false;
	}
	if (g_rom_copy != NULL) {
		free(g_rom_copy);
		g_rom_copy = NULL;
		g_rom_copy_size = 0;
	}
	g_has_bootrom = false;
	g_hit_breakpoint = false;
}

EMSCRIPTEN_KEEPALIVE
int yb_load_bootrom(const uint8_t* data, int size) {
	if (data == NULL || size < 0x100) {
		return -1;
	}
	memcpy(g_bootrom_copy, data, 0x100);
	g_has_bootrom = true;
	if (g_initialized) {
		return load_bootrom_from_memory(&g_emu.mmu, g_bootrom_copy, 0x100);
	}
	return 0;
}

EMSCRIPTEN_KEEPALIVE
void yb_clear_bootrom(void) {
	g_has_bootrom = false;
}

static int apply_loaded_rom(void) {
	if (g_rom_copy == NULL || g_rom_copy_size < 0x150) {
		return -1;
	}
	if (g_initialized) {
		destroy_emulator(&g_emu);
		g_initialized = false;
	}
	if (init_emulator(&g_emu, g_sample_rate, WASM_APU_BUFFER_FRAMES) < 0) {
		return -1;
	}
	g_initialized = true;

	if (load_rom_from_memory(&g_emu.mmu, g_rom_copy, g_rom_copy_size) < 0) {
		return -1;
	}

	if (g_has_bootrom) {
		load_bootrom_from_memory(&g_emu.mmu, g_bootrom_copy, 0x100);
	}
	else {
		skip_bootrom(&g_emu);
	}

	g_emu.should_run = true;
	g_frame_audio_frames = 0;
	g_cycle_carry = 0;
	g_hit_breakpoint = false;
	extract_title();
	return 0;
}

EMSCRIPTEN_KEEPALIVE
int yb_load_rom(const uint8_t* data, int size) {
	if (data == NULL || size < 0x150) {
		return -1;
	}
	uint8_t* copy = (uint8_t*)malloc((size_t)size);
	if (copy == NULL) {
		return -1;
	}
	memcpy(copy, data, (size_t)size);

	if (g_rom_copy != NULL) {
		free(g_rom_copy);
	}
	g_rom_copy = copy;
	g_rom_copy_size = (size_t)size;

	return apply_loaded_rom();
}

EMSCRIPTEN_KEEPALIVE
int yb_reset(void) {
	if (g_rom_copy == NULL) {
		return -1;
	}
	// Preserve battery SRAM across reset
	uint8_t* saved_ram = NULL;
	int saved_ram_size = 0;
	if (g_initialized && g_emu.mmu.cartridge.ram != NULL && g_emu.mmu.cartridge.ram_size > 0) {
		saved_ram_size = g_emu.mmu.cartridge.ram_size;
		saved_ram = (uint8_t*)malloc((size_t)saved_ram_size);
		if (saved_ram != NULL) {
			memcpy(saved_ram, g_emu.mmu.cartridge.ram, (size_t)saved_ram_size);
		}
	}

	int ret = apply_loaded_rom();
	if (ret == 0 && saved_ram != NULL && g_emu.mmu.cartridge.ram != NULL && g_emu.mmu.cartridge.ram_size == saved_ram_size) {
		memcpy(g_emu.mmu.cartridge.ram, saved_ram, (size_t)saved_ram_size);
	}
	if (saved_ram != NULL) {
		free(saved_ram);
	}
	return ret;
}

EMSCRIPTEN_KEEPALIVE
int yb_step(void) {
	if (!g_initialized || !cartridge_loaded(&g_emu)) {
		return -1;
	}
	g_hit_breakpoint = false;
	if (step(&g_emu) < 0) {
		return -1;
	}
	return 0;
}

EMSCRIPTEN_KEEPALIVE
int yb_run_frame(void) {
	if (!g_initialized || !cartridge_loaded(&g_emu)) {
		return -1;
	}

	g_frame_audio_frames = 0;
	g_emu.apu.buffer_position = 0;
	g_emu.apu.buffer_full = false;
	g_hit_breakpoint = false;

	const int target_cycles = 70224;
	int total_cycles = g_cycle_carry;
	bool check_bp = (g_breakpoint_count > 0);
	bool first_step = true;

	while (total_cycles < target_cycles) {
		if (check_bp && !first_step && g_breakpoints[g_emu.cpu.registers.pc]) {
			g_hit_breakpoint = true;
			g_cycle_carry = 0;
			break;
		}
		first_step = false;

		u16 clock_before = g_emu.apu.clock;
		if (step(&g_emu) < 0) {
			return -1;
		}
		total_cycles += (int)(u16)(g_emu.apu.clock - clock_before);

		if (g_emu.apu.buffer_full) {
			append_audio_frames(g_emu.apu.buffer, g_emu.apu.buffer_size);
			g_emu.apu.buffer_full = false;
		}
	}

	if (!g_hit_breakpoint) {
		g_cycle_carry = total_cycles - target_cycles;
	}

	if (g_emu.apu.buffer_position > 0) {
		append_audio_frames(g_emu.apu.buffer, g_emu.apu.buffer_position);
		g_emu.apu.buffer_position = 0;
	}

	return g_frame_audio_frames;
}

EMSCRIPTEN_KEEPALIVE
uint8_t* yb_get_framebuffer(void) {
	if (!g_initialized || g_emu.gpu.framebuffer == NULL) {
		return (uint8_t*)g_rgba_fb;
	}
	const int count = SCREEN_WIDTH * SCREEN_HEIGHT;
	for (int i = 0; i < count; ++i) {
		g_rgba_fb[i] = remap_pixel(g_emu.gpu.framebuffer[i]);
	}
	return (uint8_t*)g_rgba_fb;
}

EMSCRIPTEN_KEEPALIVE
uint8_t* yb_get_tiles_framebuffer(void) {
	if (!g_initialized || g_emu.mmu.memory == NULL) {
		memset(g_tiles_rgba_fb, 0, sizeof(g_tiles_rgba_fb));
		return (uint8_t*)g_tiles_rgba_fb;
	}
	u8 palette = read8(&g_emu, BGP);
	for (int ty = 0; ty < TILES_Y; ++ty) {
		for (int tx = 0; tx < TILES_X; ++tx) {
			int tile = ty * TILES_X + tx;
			for (u8 py = 0; py < TILE_HEIGHT; ++py) {
				int dst_y = ty * TILE_HEIGHT + py;
				for (u8 px = 0; px < TILE_WIDTH; ++px) {
					int dst_x = tx * TILE_WIDTH + px;
					u8 color_id = read_tile(&g_emu, tile, px, py);
					u32 rgba = pixel_from_palette(palette, color_id);
					g_tiles_rgba_fb[dst_y * TILES_FB_WIDTH + dst_x] = remap_pixel(rgba);
				}
			}
		}
	}
	return (uint8_t*)g_tiles_rgba_fb;
}

EMSCRIPTEN_KEEPALIVE
void yb_set_palette(uint32_t c0, uint32_t c1, uint32_t c2, uint32_t c3) {
	g_palette[0] = c0;
	g_palette[1] = c1;
	g_palette[2] = c2;
	g_palette[3] = c3;
}

EMSCRIPTEN_KEEPALIVE
float* yb_get_audio_buffer(void) {
	return g_frame_audio;
}

EMSCRIPTEN_KEEPALIVE
int yb_get_audio_sample_count(void) {
	return g_frame_audio_frames;
}

// Button indices: 0=Up, 1=Down, 2=Left, 3=Right, 4=A, 5=B, 6=Start, 7=Select
EMSCRIPTEN_KEEPALIVE
void yb_set_button(int button, int pressed) {
	if (!g_initialized) return;
	bool state = (pressed != 0);
	switch (button) {
	case 0: g_emu.controller.up = state; break;
	case 1: g_emu.controller.down = state; break;
	case 2: g_emu.controller.left = state; break;
	case 3: g_emu.controller.right = state; break;
	case 4: g_emu.controller.a = state; break;
	case 5: g_emu.controller.b = state; break;
	case 6: g_emu.controller.start = state; break;
	case 7: g_emu.controller.select = state; break;
	default: break;
	}
}

// Breakpoints
EMSCRIPTEN_KEEPALIVE
void yb_set_breakpoint(int addr, int enabled) {
	if (addr < 0 || addr > 0xFFFF) return;
	uint8_t val = enabled ? 1 : 0;
	if (g_breakpoints[addr] != val) {
		g_breakpoints[addr] = val;
		g_breakpoint_count += val ? 1 : -1;
	}
}

EMSCRIPTEN_KEEPALIVE
int yb_get_breakpoint(int addr) {
	if (addr < 0 || addr > 0xFFFF) return 0;
	return g_breakpoints[addr];
}

EMSCRIPTEN_KEEPALIVE
void yb_clear_breakpoints(void) {
	memset(g_breakpoints, 0, sizeof(g_breakpoints));
	g_breakpoint_count = 0;
}

EMSCRIPTEN_KEEPALIVE
int yb_hit_breakpoint(void) {
	return g_hit_breakpoint ? 1 : 0;
}

// Live debug state snapshot (36 u32 entries)
EMSCRIPTEN_KEEPALIVE
uint32_t* yb_get_debug_state(void) {
	memset(g_debug_state, 0, sizeof(g_debug_state));
	if (!g_initialized) return g_debug_state;

	g_debug_state[0]  = g_emu.cpu.registers.af;
	g_debug_state[1]  = g_emu.cpu.registers.bc;
	g_debug_state[2]  = g_emu.cpu.registers.de;
	g_debug_state[3]  = g_emu.cpu.registers.hl;
	g_debug_state[4]  = g_emu.cpu.registers.sp;
	g_debug_state[5]  = g_emu.cpu.registers.pc;
	g_debug_state[6]  = g_emu.cpu.IME ? 1u : 0u;
	g_debug_state[7]  = g_emu.cpu.halted ? 1u : 0u;

	g_debug_state[8]  = g_emu.mmu.cartridge.rom_bank;
	g_debug_state[9]  = g_emu.mmu.cartridge.ram_bank;
	g_debug_state[10] = (uint32_t)g_emu.mmu.cartridge.rom_size;
	g_debug_state[11] = (uint32_t)g_emu.mmu.cartridge.ram_size;
	g_debug_state[12] = g_emu.mmu.cartridge.type;
	g_debug_state[13] = g_emu.mmu.cartridge.ram_enabled ? 1u : 0u;
	g_debug_state[14] = cart_has_rtc(g_emu.mmu.cartridge.type) ? 1u : 0u;
	g_debug_state[15] = g_emu.mmu.cartridge.num_rom_banks;

	g_debug_state[16] = (uint32_t)(g_emu.timer.clock >> 8); // DIV
	g_debug_state[17] = g_emu.timer.clock;
	g_debug_state[18] = g_emu.mmu.memory ? g_emu.mmu.memory[TIMA] : 0;
	g_debug_state[19] = g_emu.mmu.memory ? g_emu.mmu.memory[TMA] : 0;
	g_debug_state[20] = g_emu.mmu.memory ? (g_emu.mmu.memory[TAC] | 0xF8u) : 0xF8u;
	g_debug_state[21] = g_emu.mmu.memory ? (g_emu.mmu.memory[IF] | 0xE0u) : 0xE0u;
	g_debug_state[22] = g_emu.mmu.memory ? g_emu.mmu.memory[IE] : 0;

	g_debug_state[23] = g_emu.gpu.lcdc;
	g_debug_state[24] = g_emu.gpu.stat;
	g_debug_state[25] = g_emu.gpu.ly;
	g_debug_state[26] = g_emu.gpu.lyc;
	g_debug_state[27] = g_emu.gpu.scx;
	g_debug_state[28] = g_emu.gpu.scy;
	g_debug_state[29] = g_emu.gpu.wx;
	g_debug_state[30] = g_emu.gpu.wy;
	g_debug_state[31] = (uint32_t)g_emu.gpu.clock;
	g_debug_state[32] = g_emu.mmu.memory ? g_emu.mmu.memory[BGP] : 0;
	g_debug_state[33] = g_emu.mmu.memory ? g_emu.mmu.memory[OBP0] : 0;
	g_debug_state[34] = g_emu.mmu.memory ? g_emu.mmu.memory[OBP1] : 0;

	g_debug_state[35] = g_emu.mmu.cartridge.rtc.seconds;
	g_debug_state[36] = g_emu.mmu.cartridge.rtc.minutes;
	g_debug_state[37] = g_emu.mmu.cartridge.rtc.hours;
	g_debug_state[38] = (uint32_t)g_emu.mmu.cartridge.rtc.days_low | (((uint32_t)(g_emu.mmu.cartridge.rtc.days_high & 1u)) << 8);
	g_debug_state[39] = g_emu.mmu.in_bios ? 1u : 0u;

	return g_debug_state;
}

// Memory viewer snapshot
EMSCRIPTEN_KEEPALIVE
uint8_t* yb_snapshot_memory(void) {
	if (!g_initialized || g_emu.mmu.memory == NULL) {
		memset(g_mem_snapshot, 0, sizeof(g_mem_snapshot));
		return g_mem_snapshot;
	}
	for (int i = 0; i < 0x10000; ++i) {
		g_mem_snapshot[i] = read8(&g_emu, (u16)i);
	}
	return g_mem_snapshot;
}

EMSCRIPTEN_KEEPALIVE
void yb_write_memory(int addr, int val) {
	if (!g_initialized || addr < 0 || addr > 0xFFFF) return;
	write8(&g_emu, (u16)addr, (u8)(val & 0xFF));
}

// Disassembler using yolahboy-core's opcode tables
static int op_operand_bytes(const Operation* op) {
	int extra = 0;
	switch (op->source_addr_mode) {
	case MEM_READ:
	case MEM_READ_ADDR_OFFSET:
		extra += 1;
		break;
	case MEM_READ16:
	case MEM_READ_ADDR:
		extra += 2;
		break;
	default:
		break;
	}
	switch (op->dest_addr_mode) {
	case MEM_READ_ADDR_OFFSET:
		extra += 1;
		break;
	case MEM_READ_ADDR:
		extra += 2;
		break;
	default:
		break;
	}
	return extra;
}

EMSCRIPTEN_KEEPALIVE
int yb_disasm_len(int addr) {
	if (!g_initialized || addr < 0 || addr > 0xFFFF) return 1;
	u8 opcode = read8(&g_emu, (u16)addr);
	if (opcode == 0xCB) return 2;
	const Operation* op = &operations[opcode];
	return 1 + op_operand_bytes(op);
}

EMSCRIPTEN_KEEPALIVE
const char* yb_disasm_at(int addr) {
	g_disasm_buf[0] = '\0';
	if (!g_initialized || addr < 0 || addr > 0xFFFF) {
		snprintf(g_disasm_buf, sizeof(g_disasm_buf), "NOP");
		return g_disasm_buf;
	}

	u16 pc = (u16)addr;
	u8 opcode = read8(&g_emu, pc);
	const Operation* op = &operations[opcode];

	if (op->type == CB) {
		u8 cb_op = read8(&g_emu, (u16)(pc + 1));
		const Operation* cb = &cb_operations[cb_op];
		if (cb->mnemonic != NULL && cb->type != UNIMPLEMENTED) {
			snprintf(g_disasm_buf, sizeof(g_disasm_buf), "%s", cb->mnemonic);
		}
		else {
			snprintf(g_disasm_buf, sizeof(g_disasm_buf), "UNIMPL CB %02X", cb_op);
		}
		return g_disasm_buf;
	}

	if (op->type == UNIMPLEMENTED || op->mnemonic == NULL) {
		snprintf(g_disasm_buf, sizeof(g_disasm_buf), "DB %02X", opcode);
		return g_disasm_buf;
	}

	int extra = op_operand_bytes(op);
	if (extra == 1) {
		u8 imm8 = read8(&g_emu, (u16)(pc + 1));
		snprintf(g_disasm_buf, sizeof(g_disasm_buf), "%s %02X", op->mnemonic, imm8);
	}
	else if (extra == 2) {
		u16 imm16 = read16(&g_emu, (u16)(pc + 1));
		snprintf(g_disasm_buf, sizeof(g_disasm_buf), "%s %04X", op->mnemonic, imm16);
	}
	else {
		snprintf(g_disasm_buf, sizeof(g_disasm_buf), "%s", op->mnemonic);
	}
	return g_disasm_buf;
}

// Cartridge & Save RAM helpers
EMSCRIPTEN_KEEPALIVE
uint8_t* yb_get_save_ram(void) {
	if (!g_initialized) return NULL;
	return g_emu.mmu.cartridge.ram;
}

EMSCRIPTEN_KEEPALIVE
int yb_get_save_ram_size(void) {
	if (!g_initialized) return 0;
	return g_emu.mmu.cartridge.ram_size;
}

EMSCRIPTEN_KEEPALIVE
int yb_load_save_ram(const uint8_t* data, int size) {
	if (!g_initialized || data == NULL || size <= 0) return -1;
	if (g_emu.mmu.cartridge.ram == NULL || g_emu.mmu.cartridge.ram_size <= 0) return -1;
	int to_copy = (size < g_emu.mmu.cartridge.ram_size) ? size : g_emu.mmu.cartridge.ram_size;
	memcpy(g_emu.mmu.cartridge.ram, data, (size_t)to_copy);
	return to_copy;
}

EMSCRIPTEN_KEEPALIVE
int yb_has_battery(void) {
	if (!g_initialized) return 0;
	return cart_has_battery(g_emu.mmu.cartridge.type) ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE
const char* yb_get_cart_title(void) {
	return g_title;
}

EMSCRIPTEN_KEEPALIVE
int yb_get_cart_type(void) {
	if (!g_initialized) return -1;
	return (int)g_emu.mmu.cartridge.type;
}

EMSCRIPTEN_KEEPALIVE
int yb_get_rom_bank(void) {
	if (!g_initialized) return 0;
	return (int)g_emu.mmu.cartridge.rom_bank;
}

EMSCRIPTEN_KEEPALIVE
int yb_get_ram_bank(void) {
	if (!g_initialized) return 0;
	return (int)g_emu.mmu.cartridge.ram_bank;
}
