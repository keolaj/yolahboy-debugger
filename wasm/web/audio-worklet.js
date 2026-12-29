class YolahBoyAudioProcessor extends AudioWorkletProcessor {
	constructor() {
		super();
		// 16384 stereo frames (~341ms at 48kHz)
		this.capacity = 16384;
		this.mask = this.capacity - 1;
		this.leftRing = new Float32Array(this.capacity);
		this.rightRing = new Float32Array(this.capacity);
		this.readIdx = 0;
		this.writeIdx = 0;
		this.lastL = 0;
		this.lastR = 0;
		this.reportCounter = 0;

		this.port.onmessage = (event) => {
			const data = event.data;
			if (!data) return;

			if (data.type === 'clear') {
				this.readIdx = 0;
				this.writeIdx = 0;
				this.lastL = 0;
				this.lastR = 0;
				return;
			}

			if (data.type === 'samples' && data.interleaved) {
				const interleaved = data.interleaved;
				const numFrames = interleaved.length >> 1;

				// Cap latency to ~120ms (~6000 frames) by advancing read pointer if overflowed
				const maxBuffered = 6144;
				let available = (this.writeIdx - this.readIdx) & this.mask;
				if (available + numFrames > maxBuffered) {
					const drop = (available + numFrames) - maxBuffered;
					this.readIdx = (this.readIdx + drop) & this.mask;
				}

				for (let i = 0; i < numFrames; i++) {
					const idx = this.writeIdx;
					this.leftRing[idx] = interleaved[i * 2];
					this.rightRing[idx] = interleaved[i * 2 + 1];
					this.writeIdx = (idx + 1) & this.mask;
				}
			}
		};
	}

	process(_inputs, outputs) {
		const output = outputs[0];
		if (!output || output.length === 0) return true;

		const outL = output[0];
		const outR = output.length > 1 ? output[1] : null;
		const frames = outL.length;

		let available = (this.writeIdx - this.readIdx) & this.mask;

		for (let i = 0; i < frames; i++) {
			if (available > 0) {
				const idx = this.readIdx;
				const l = this.leftRing[idx];
				const r = this.rightRing[idx];
				this.readIdx = (idx + 1) & this.mask;
				available--;
				this.lastL = l;
				this.lastR = r;
				outL[i] = l;
				if (outR) outR[i] = r;
			} else {
				// Smooth decay on brief underrun avoids harsh clicks/pops
				this.lastL *= 0.95;
				this.lastR *= 0.95;
				outL[i] = this.lastL;
				if (outR) outR[i] = this.lastR;
			}
		}

		// Report buffer level periodically (~15ms) so main thread can smoothly pace emulation
		this.reportCounter += frames;
		if (this.reportCounter >= 768) {
			this.reportCounter = 0;
			this.port.postMessage({ type: 'level', bufferedFrames: available });
		}

		return true;
	}
}

registerProcessor('yolahboy-audio-processor', YolahBoyAudioProcessor);
