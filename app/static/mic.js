// Runs on the audio thread: passes the microphone's sound to the page in blocks of about 20 ms.
registerProcessor('mic',class extends AudioWorkletProcessor {
  constructor() { super(); this.block = new Float32Array(1024); this.used = 0; }
  process([input]) {
    const sound = input[0];
    if (sound) for (const value of sound) {
      this.block[this.used++] = value;
      if (this.used === this.block.length) { this.port.postMessage(this.block); this.used = 0; }
    }
    return true;
  }
});
