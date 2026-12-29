import createYolahBoy from './dist/yolahboy.js';

export const GB_WIDTH = 160;
export const GB_HEIGHT = 144;
export const TILES_WIDTH = 128;
export const TILES_HEIGHT = 192;
export const GB_FPS = 4194304 / 70224; // 59.7275 Hz

export const BUTTONS = {
	up: 0,
	down: 1,
	left: 2,
	right: 3,
	a: 4,
	b: 5,
	start: 6,
	select: 7,
};

export const PALETTES = {
	yolahboy: [0xc7c6c6ff, 0x7c6d80ff, 0x382843ff, 0x000000ff],
	dmg:      [0x9bbc0fff, 0x8bac0fff, 0x306230ff, 0x0f380fff],
	pocket:   [0xe0f8d0ff, 0x88c070ff, 0x346856ff, 0x081820ff],
	bw:       [0xf4f4f4ff, 0xa8a8a8ff, 0x545454ff, 0x101010ff],
};

const KEY_MAP = {
	ArrowUp: 'up',
	KeyW: 'up',
	ArrowDown: 'down',
	KeyS: 'down',
	ArrowLeft: 'left',
	KeyA: 'left',
	ArrowRight: 'right',
	KeyD: 'right',
	KeyZ: 'a',
	KeyJ: 'a',
	KeyX: 'b',
	KeyK: 'b',
	Enter: 'start',
	KeyI: 'start',
	ShiftRight: 'select',
	ShiftLeft: 'select',
	KeyU: 'select',
};

export const CART_TYPES = {
	0x00: 'ROM ONLY',
	0x01: 'MBC1',
	0x02: 'MBC1+RAM',
	0x03: 'MBC1+RAM+BATTERY',
	0x05: 'MBC2',
	0x06: 'MBC2+BATTERY',
	0x0F: 'MBC3+TIMER+BATTERY',
	0x10: 'MBC3+TIMER+RAM+BATTERY',
	0x11: 'MBC3',
	0x12: 'MBC3+RAM',
	0x13: 'MBC3+RAM+BATTERY',
};

export class YolahBoyPlayer {
	constructor(options = {}) {
		this.canvas = options.canvas;
		this.ctx = this.canvas.getContext('2d', { alpha: false });
		this.canvas.width = GB_WIDTH;
		this.canvas.height = GB_HEIGHT;
		this.imageData = this.ctx.createImageData(GB_WIDTH, GB_HEIGHT);

		this.tilesCanvas = options.tilesCanvas || null;
		this.tilesCtx = this.tilesCanvas ? this.tilesCanvas.getContext('2d', { alpha: false }) : null;
		if (this.tilesCanvas) {
			this.tilesCanvas.width = TILES_WIDTH;
			this.tilesCanvas.height = TILES_HEIGHT;
			this.tilesImageData = this.tilesCtx.createImageData(TILES_WIDTH, TILES_HEIGHT);
		}

		this.workletUrl = options.workletUrl || new URL('./audio-worklet.js', import.meta.url).href;
		this.onStatus = options.onStatus || (() => {});
		this.onRomLoaded = options.onRomLoaded || (() => {});
		this.onFrame = options.onFrame || (() => {});
		this.onBreakpoint = options.onBreakpoint || (() => {});

		this.wasm = null;
		this.audioCtx = null;
		this.audioNode = null;
		this.gainNode = null;
		this.bufferedAudioFrames = 0;

		this.running = false;
		this.romLoaded = false;
		this.muted = false;
		this.volume = 0.7;
		this.rafId = null;
		this.lastTimestamp = 0;
		this.accumulatorMs = 0;
		this.lastSaveTimestamp = 0;
		this.fpsFrames = 0;
		this.fpsLastTime = 0;
		this.currentFps = 0;
		this.cartTitle = '';

		// Track input sources separately so an idle gamepad never overwrites keyboard/touch input
		this.inputSources = {
			keyboard: new Set(),
			pointer: new Set(),
			gamepad: new Set(),
		};

		this._boundKeyDown = this._onKeyDown.bind(this);
		this._boundKeyUp = this._onKeyUp.bind(this);
		this._boundBlur = this._onBlur.bind(this);
		this._boundLoop = this._loop.bind(this);
		this._boundPageHide = () => this.saveBatteryRam();
	}

	async init() {
		this.wasm = await createYolahBoy();
		this.wasm._yb_init(48000);
		window.addEventListener('keydown', this._boundKeyDown);
		window.addEventListener('keyup', this._boundKeyUp);
		window.addEventListener('blur', this._boundBlur);
		window.addEventListener('pagehide', this._boundPageHide);
		this.onStatus({ ready: true });
	}

	async _ensureAudio() {
		if (!this.audioCtx) {
			const AudioCtx = window.AudioContext || window.webkitAudioContext;
			this.audioCtx = new AudioCtx({ sampleRate: 48000 });
			this.gainNode = this.audioCtx.createGain();
			this.gainNode.gain.value = this.muted ? 0 : this.volume;
			this.gainNode.connect(this.audioCtx.destination);

			if (this.audioCtx.audioWorklet) {
				await this.audioCtx.audioWorklet.addModule(this.workletUrl);
				this.audioNode = new AudioWorkletNode(this.audioCtx, 'yolahboy-audio-processor', {
					numberOfInputs: 0,
					numberOfOutputs: 1,
					outputChannelCount: [2],
				});
				this.audioNode.port.onmessage = (event) => {
					if (event.data && event.data.type === 'level') {
						this.bufferedAudioFrames = event.data.bufferedFrames;
					}
				};
				this.audioNode.connect(this.gainNode);
			}

			if (this.audioCtx.sampleRate !== 48000 && this.wasm) {
				const prevRom = this._lastRomBytes;
				this.wasm._yb_init(this.audioCtx.sampleRate);
				if (prevRom) {
					this._loadRomIntoWasm(prevRom);
				}
			}
		}

		if (this.audioCtx.state === 'suspended') {
			await this.audioCtx.resume();
		}
	}

	_loadRomIntoWasm(romBytes) {
		const ptr = this.wasm._yb_alloc(romBytes.length);
		if (!ptr) throw new Error('Failed to allocate WASM memory for ROM');
		try {
			this.wasm.HEAPU8.set(romBytes, ptr);
			const res = this.wasm._yb_load_rom(ptr, romBytes.length);
			if (res < 0) throw new Error('Invalid Game Boy ROM');
		} finally {
			this.wasm._yb_free(ptr);
		}
	}

	loadBootrom(bytes) {
		if (!this.wasm || !bytes || bytes.length < 0x100) return false;
		const ptr = this.wasm._yb_alloc(bytes.length);
		if (!ptr) return false;
		try {
			this.wasm.HEAPU8.set(bytes, ptr);
			return this.wasm._yb_load_bootrom(ptr, bytes.length) === 0;
		} finally {
			this.wasm._yb_free(ptr);
		}
	}

	clearBootrom() {
		if (!this.wasm) return;
		this.wasm._yb_clear_bootrom();
	}

	async loadRom(romBytes, autoStart = true) {
		if (!this.wasm) await this.init();
		if (this.romLoaded) {
			this.saveBatteryRam();
		}

		this._lastRomBytes = new Uint8Array(romBytes);
		await this._ensureAudio();
		this._loadRomIntoWasm(this._lastRomBytes);

		if (this.audioNode) {
			this.audioNode.port.postMessage({ type: 'clear' });
		}
		this.bufferedAudioFrames = 0;
		this.romLoaded = true;

		const titlePtr = this.wasm._yb_get_cart_title();
		this.cartTitle = this.wasm.UTF8ToString(titlePtr).trim() || 'UNTITLED';
		const cartType = this.wasm._yb_get_cart_type();
		const hasBattery = this.wasm._yb_has_battery() === 1;

		if (hasBattery) {
			this._restoreBatteryRam();
		}

		this._renderFrame();
		this.renderTiles();

		this.onRomLoaded({
			title: this.cartTitle,
			cartType,
			cartTypeName: CART_TYPES[cartType] || `0x${cartType.toString(16).toUpperCase()}`,
			hasBattery,
			ramSize: this.wasm._yb_get_save_ram_size(),
		});

		if (autoStart) {
			this.start();
		}
	}

	start() {
		if (!this.romLoaded || this.running) return;
		this.running = true;
		this.lastTimestamp = performance.now();
		this.fpsLastTime = this.lastTimestamp;
		this.fpsFrames = 0;
		this.accumulatorMs = 0;
		if (this.audioCtx && this.audioCtx.state === 'suspended') {
			this.audioCtx.resume();
		}
		this.rafId = requestAnimationFrame(this._boundLoop);
	}

	pause() {
		this.running = false;
		if (this.rafId !== null) {
			cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
		if (this.audioNode) {
			this.audioNode.port.postMessage({ type: 'clear' });
		}
		this.saveBatteryRam();
	}

	reset() {
		if (!this.wasm || !this.romLoaded) return;
		this.saveBatteryRam();
		this.wasm._yb_reset();
		if (this.audioNode) {
			this.audioNode.port.postMessage({ type: 'clear' });
		}
		this.bufferedAudioFrames = 0;
		this._renderFrame();
		this.renderTiles();
		this.onFrame();
	}

	stepInstruction() {
		if (!this.wasm || !this.romLoaded) return false;
		if (this.running) {
			this.pause();
		}
		const ok = this.wasm._yb_step() === 0;
		this._renderFrame();
		this.renderTiles();
		this.onFrame();
		return ok;
	}

	setPalette(nameOrColors) {
		if (!this.wasm) return;
		const colors = typeof nameOrColors === 'string' ? PALETTES[nameOrColors] : nameOrColors;
		if (!colors || colors.length < 4) return;
		this.wasm._yb_set_palette(colors[0] >>> 0, colors[1] >>> 0, colors[2] >>> 0, colors[3] >>> 0);
		if (this.romLoaded) {
			this._renderFrame();
			this.renderTiles();
		}
	}

	setVolume(vol) {
		this.volume = Math.max(0, Math.min(1, vol));
		if (this.gainNode) {
			this.gainNode.gain.value = this.muted ? 0 : this.volume;
		}
	}

	setMuted(muted) {
		this.muted = Boolean(muted);
		if (this.gainNode) {
			this.gainNode.gain.value = this.muted ? 0 : this.volume;
		}
	}

	setButton(button, pressed, source = 'pointer') {
		if (!this.wasm) return;
		const name = typeof button === 'string'
			? button
			: Object.keys(BUTTONS).find((k) => BUTTONS[k] === button);
		if (!name || BUTTONS[name] === undefined) return;

		const set = this.inputSources[source] || this.inputSources.pointer;
		if (pressed) {
			set.add(name);
		} else {
			set.delete(name);
		}
		this._syncButton(name);
	}

	_syncButton(name) {
		if (!this.wasm) return;
		const idx = BUTTONS[name];
		if (idx === undefined) return;
		const active =
			this.inputSources.keyboard.has(name) ||
			this.inputSources.pointer.has(name) ||
			this.inputSources.gamepad.has(name);
		this.wasm._yb_set_button(idx, active ? 1 : 0);
	}

	_syncAllButtons() {
		for (const name of Object.keys(BUTTONS)) {
			this._syncButton(name);
		}
	}

	// Debugger inspection methods
	getDebugState() {
		if (!this.wasm) return null;
		const ptr = this.wasm._yb_get_debug_state();
		const u32 = this.wasm.HEAPU32;
		const i = ptr >> 2;
		return {
			af: u32[i + 0],
			bc: u32[i + 1],
			de: u32[i + 2],
			hl: u32[i + 3],
			sp: u32[i + 4],
			pc: u32[i + 5],
			ime: u32[i + 6] !== 0,
			halted: u32[i + 7] !== 0,
			romBank: u32[i + 8],
			ramBank: u32[i + 9],
			romSize: u32[i + 10],
			ramSize: u32[i + 11],
			cartType: u32[i + 12],
			ramEnabled: u32[i + 13] !== 0,
			hasRtc: u32[i + 14] !== 0,
			numRomBanks: u32[i + 15],
			div: u32[i + 16],
			timerClock: u32[i + 17],
			tima: u32[i + 18],
			tma: u32[i + 19],
			tac: u32[i + 20],
			ifReg: u32[i + 21],
			ieReg: u32[i + 22],
			lcdc: u32[i + 23],
			stat: u32[i + 24],
			ly: u32[i + 25],
			lyc: u32[i + 26],
			scx: u32[i + 27],
			scy: u32[i + 28],
			wx: u32[i + 29],
			wy: u32[i + 30],
			gpuClock: u32[i + 31],
			bgp: u32[i + 32],
			obp0: u32[i + 33],
			obp1: u32[i + 34],
			rtcSeconds: u32[i + 35],
			rtcMinutes: u32[i + 36],
			rtcHours: u32[i + 37],
			rtcDays: u32[i + 38],
			inBios: u32[i + 39] !== 0,
		};
	}

	renderTiles() {
		if (!this.wasm || !this.tilesCtx || !this.tilesImageData) return;
		const ptr = this.wasm._yb_get_tiles_framebuffer();
		const view = this.wasm.HEAPU8.subarray(ptr, ptr + TILES_WIDTH * TILES_HEIGHT * 4);
		this.tilesImageData.data.set(view);
		this.tilesCtx.putImageData(this.tilesImageData, 0, 0);
	}

	snapshotMemory() {
		if (!this.wasm) return null;
		const ptr = this.wasm._yb_snapshot_memory();
		return this.wasm.HEAPU8.subarray(ptr, ptr + 0x10000);
	}

	writeMemory(addr, val) {
		if (!this.wasm) return;
		this.wasm._yb_write_memory(addr & 0xFFFF, val & 0xFF);
	}

	disassembleRange(startAddr, count = 40) {
		if (!this.wasm) return [];
		const rows = [];
		let addr = startAddr & 0xFFFF;
		for (let i = 0; i < count && addr <= 0xFFFF; i++) {
			const textPtr = this.wasm._yb_disasm_at(addr);
			const text = this.wasm.UTF8ToString(textPtr);
			const len = this.wasm._yb_disasm_len(addr) || 1;
			const bp = this.wasm._yb_get_breakpoint(addr) !== 0;
			rows.push({ addr, text, len, bp });
			addr += len;
		}
		return rows;
	}

	setBreakpoint(addr, enabled) {
		if (!this.wasm) return;
		this.wasm._yb_set_breakpoint(addr & 0xFFFF, enabled ? 1 : 0);
	}

	clearBreakpoints() {
		if (!this.wasm) return;
		this.wasm._yb_clear_breakpoints();
	}

	_saveKey() {
		return `yolahboy_sav_${this.cartTitle}`;
	}

	saveBatteryRam() {
		if (!this.wasm || !this.romLoaded || this.wasm._yb_has_battery() !== 1) return;
		const size = this.wasm._yb_get_save_ram_size();
		const ptr = this.wasm._yb_get_save_ram();
		if (!ptr || size <= 0) return;

		try {
			const bytes = this.wasm.HEAPU8.subarray(ptr, ptr + size);
			let binary = '';
			const chunk = 0x8000;
			for (let i = 0; i < bytes.length; i += chunk) {
				binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
			}
			localStorage.setItem(this._saveKey(), btoa(binary));
		} catch {
			// Ignore storage quota / private mode errors
		}
	}

	_restoreBatteryRam() {
		try {
			const encoded = localStorage.getItem(this._saveKey());
			if (!encoded) return;
			const binary = atob(encoded);
			const bytes = new Uint8Array(binary.length);
			for (let i = 0; i < binary.length; i++) {
				bytes[i] = binary.charCodeAt(i);
			}
			this.importSaveRam(bytes);
		} catch {
			// Ignore malformed storage data
		}
	}

	exportSaveRam() {
		if (!this.wasm || !this.romLoaded) return null;
		const size = this.wasm._yb_get_save_ram_size();
		const ptr = this.wasm._yb_get_save_ram();
		if (!ptr || size <= 0) return null;
		return new Uint8Array(this.wasm.HEAPU8.subarray(ptr, ptr + size));
	}

	importSaveRam(bytes) {
		if (!this.wasm || !this.romLoaded || !bytes || bytes.length === 0) return false;
		const ptr = this.wasm._yb_alloc(bytes.length);
		if (!ptr) return false;
		try {
			this.wasm.HEAPU8.set(bytes, ptr);
			return this.wasm._yb_load_save_ram(ptr, bytes.length) > 0;
		} finally {
			this.wasm._yb_free(ptr);
		}
	}

	_pollGamepad() {
		const pads = navigator.getGamepads ? navigator.getGamepads() : [];
		const pad = pads && Array.from(pads).find((p) => p && p.connected);
		if (!pad) {
			if (this.inputSources.gamepad.size > 0) {
				this.inputSources.gamepad.clear();
				this._syncAllButtons();
			}
			return;
		}
		const b = pad.buttons;
		const axX = pad.axes[0] || 0;
		const axY = pad.axes[1] || 0;
		this.setButton('a', Boolean(b[0]?.pressed || b[1]?.pressed), 'gamepad');
		this.setButton('b', Boolean(b[2]?.pressed || b[3]?.pressed), 'gamepad');
		this.setButton('select', Boolean(b[8]?.pressed), 'gamepad');
		this.setButton('start', Boolean(b[9]?.pressed), 'gamepad');
		this.setButton('up', Boolean(b[12]?.pressed || axY < -0.5), 'gamepad');
		this.setButton('down', Boolean(b[13]?.pressed || axY > 0.5), 'gamepad');
		this.setButton('left', Boolean(b[14]?.pressed || axX < -0.5), 'gamepad');
		this.setButton('right', Boolean(b[15]?.pressed || axX > 0.5), 'gamepad');
	}

	_stepAndSubmitFrame() {
		const numAudioFrames = this.wasm._yb_run_frame();
		if (numAudioFrames < 0) {
			this.pause();
			return false;
		}

		if (numAudioFrames > 0 && this.audioNode) {
			const audioPtr = this.wasm._yb_get_audio_buffer();
			const floatOffset = audioPtr >> 2;
			const copy = new Float32Array(numAudioFrames * 2);
			copy.set(this.wasm.HEAPF32.subarray(floatOffset, floatOffset + numAudioFrames * 2));
			this.audioNode.port.postMessage({ type: 'samples', interleaved: copy }, [copy.buffer]);
			this.bufferedAudioFrames += numAudioFrames;
		}

		if (this.wasm._yb_hit_breakpoint() === 1) {
			const state = this.getDebugState();
			this.pause();
			this._renderFrame();
			this.renderTiles();
			this.onBreakpoint(state ? state.pc : 0);
			this.onFrame();
			return false;
		}

		return true;
	}

	_renderFrame() {
		const fbPtr = this.wasm._yb_get_framebuffer();
		const fbView = this.wasm.HEAPU8.subarray(fbPtr, fbPtr + GB_WIDTH * GB_HEIGHT * 4);
		this.imageData.data.set(fbView);
		this.ctx.putImageData(this.imageData, 0, 0);
	}

	_loop(now) {
		if (!this.running) return;

		const frameMs = 1000 / GB_FPS;
		let dt = now - this.lastTimestamp;
		this.lastTimestamp = now;
		if (dt > 100) dt = frameMs;
		this.accumulatorMs += dt;

		this._pollGamepad();

		const sampleRate = this.audioCtx ? this.audioCtx.sampleRate : 48000;
		const lowWaterFrames = Math.floor(sampleRate * 0.03);
		const highWaterFrames = Math.floor(sampleRate * 0.085);

		let framesRun = 0;
		while (this.accumulatorMs >= frameMs && framesRun < 3) {
			if (this.audioNode && this.bufferedAudioFrames > highWaterFrames) {
				this.accumulatorMs -= frameMs;
				break;
			}
			if (!this._stepAndSubmitFrame()) return;
			this.accumulatorMs -= frameMs;
			framesRun++;
		}

		if (framesRun === 0 && this.audioNode && this.bufferedAudioFrames < lowWaterFrames) {
			if (this._stepAndSubmitFrame()) {
				framesRun++;
			}
		}

		if (framesRun > 0) {
			this._renderFrame();
			this.renderTiles();
			this.fpsFrames += framesRun;
			this.onFrame();
		}

		if (now - this.fpsLastTime >= 400) {
			this.currentFps = (this.fpsFrames * 1000) / (now - this.fpsLastTime);
			this.fpsFrames = 0;
			this.fpsLastTime = now;
			this.onStatus({
				fps: this.currentFps,
				romBank: this.wasm._yb_get_rom_bank(),
				ramBank: this.wasm._yb_get_ram_bank(),
			});
		}

		if (now - this.lastSaveTimestamp >= 5000) {
			this.lastSaveTimestamp = now;
			this.saveBatteryRam();
		}

		this.rafId = requestAnimationFrame(this._boundLoop);
	}

	_onKeyDown(event) {
		const btn = KEY_MAP[event.code];
		if (!btn) return;
		const el = event.target;
		if (el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['range', 'file', 'checkbox', 'radio', 'button'].includes(el.type)))) {
			return;
		}
		event.preventDefault();
		this.setButton(btn, true, 'keyboard');
	}

	_onKeyUp(event) {
		const btn = KEY_MAP[event.code];
		if (!btn) return;
		this.setButton(btn, false, 'keyboard');
	}

	_onBlur() {
		this.inputSources.keyboard.clear();
		this.inputSources.pointer.clear();
		this._syncAllButtons();
	}

	destroy() {
		this.pause();
		window.removeEventListener('keydown', this._boundKeyDown);
		window.removeEventListener('keyup', this._boundKeyUp);
		window.removeEventListener('blur', this._boundBlur);
		window.removeEventListener('pagehide', this._boundPageHide);
		if (this.audioCtx) {
			this.audioCtx.close();
			this.audioCtx = null;
		}
		if (this.wasm) {
			this.wasm._yb_destroy();
			this.wasm = null;
		}
	}
}
