/*
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
/** Browser-owned microphone capture and native Web Audio resampling. */
/** Capture failure whose message is localized by the caller. */
class BotsRecordingError extends Error {
    kind;
    constructor(kind) {
        super(kind);
        this.kind = kind;
        this.name = 'BotsRecordingError';
    }
}
/**
 * Encode mono floating-point samples as the canonical PCM16 WAV accepted by the Host.
 * @param samples - native-resampled 16 kHz mono samples.
 * @returns complete little-endian WAV bytes.
 */
function encodeBotsWave(samples) {
    const bytes = new Uint8Array(44 + samples.length * 2);
    const view = new DataView(bytes.buffer);
    const text = (at, value) => { for (let i = 0; i < value.length; i++)
        bytes[at + i] = value.charCodeAt(i); };
    text(0, 'RIFF');
    view.setUint32(4, bytes.length - 8, true);
    text(8, 'WAVE');
    text(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 16000, true);
    view.setUint32(28, 32000, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    text(36, 'data');
    view.setUint32(40, samples.length * 2, true);
    for (const [i, sample] of samples.entries()) {
        const value = Math.max(-1, Math.min(1, sample));
        view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
    }
    return bytes;
}
/**
 * Encode the binary recording for the existing JSON Remote carrier.
 * @param bytes - complete recording.
 * @returns base64 with no data URL prefix.
 */
function botsAudioBase64(bytes) {
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192)
        text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
}
/** One microphone acquisition, including a permission prompt that may settle after cancellation. */
class BotsRecording {
    onDispose;
    deviceId;
    stream;
    recorder;
    context;
    analyser;
    samples = new Float32Array(256);
    chunks = [];
    pcm = [];
    pcmFrames = 0;
    pcmTap;
    lifetime = new AbortController();
    disposal;
    constructor(onDispose, deviceId = '') {
        this.onDispose = onDispose;
        this.deviceId = deviceId;
    }
    /**
     * Acquire the selected microphone without recording or playing audio.
     * @param onError - receives device interruptions before resource release completes.
     * @returns after the level analyser starts; cancelled grants release their tracks immediately.
     */
    async preview(onError) {
        const devices = navigator.mediaDevices;
        if (!devices)
            throw new BotsRecordingError('unavailable');
        let stream;
        try {
            stream = await devices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true,
                    ...(this.deviceId === '' ? {} : { deviceId: { exact: this.deviceId } }) }, video: false });
        }
        catch (error) {
            if (error instanceof DOMException) {
                if (error.name === 'NotAllowedError')
                    throw new BotsRecordingError('permission');
                if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError')
                    throw new BotsRecordingError('deviceMissing');
            }
            throw error;
        }
        if (this.lifetime.signal.aborted) {
            stream.getTracks().forEach((track) => { track.stop(); });
            throw new BotsRecordingError('cancelled');
        }
        this.stream = stream;
        try {
            this.context = new AudioContext();
            this.analyser = this.context.createAnalyser();
            this.analyser.fftSize = this.samples.length;
            this.context.createMediaStreamSource(stream).connect(this.analyser);
            for (const track of stream.getTracks())
                track.addEventListener('ended', () => {
                    this.interrupted(onError);
                }, { signal: this.lifetime.signal });
        }
        catch (error) {
            await this.dispose();
            throw error;
        }
    }
    /**
     * Acquire the selected microphone and record audio for transcription.
     * @param onError - receives failures during capture, before asynchronous resource release finishes.
     * @returns after capture starts; a cancelled permission grant immediately releases its tracks.
     */
    async start(onError, maxDurationSeconds = 60) {
        if (typeof MediaRecorder === 'undefined')
            throw new BotsRecordingError('unavailable');
        await this.preview(onError);
        if (this.lifetime.signal.aborted)
            throw new BotsRecordingError('cancelled');
        try {
            this.recorder = new MediaRecorder(this.stream);
            this.recorder.ondataavailable = (event) => { if (!this.lifetime.signal.aborted && event.data.size > 0)
                this.chunks.push(event.data); };
            this.recorder.onerror = () => { this.interrupted(onError); };
            this.recorder.start();
            // Keep a bounded PCM copy in case the desktop decoder rejects the recorded container.
            if (this.context.createScriptProcessor) {
                const limit = Math.ceil(this.context.sampleRate * maxDurationSeconds);
                this.pcmTap = this.context.createScriptProcessor(2048, 1, 1);
                this.pcmTap.onaudioprocess = event => {
                    const samples = event.inputBuffer.getChannelData(0);
                    const remaining = limit - this.pcmFrames;
                    if (remaining <= 0 || this.lifetime.signal.aborted) return;
                    const chunk = samples.slice(0, remaining);
                    this.pcm.push(chunk);
                    this.pcmFrames += chunk.length;
                };
                this.analyser.connect(this.pcmTap);
                this.pcmTap.connect(this.context.destination);
                if (this.context.state === "suspended") void this.context.resume().catch(() => undefined);
            }
        }
        catch (error) {
            await this.dispose();
            throw error;
        }
    }
    interrupted(onError) {
        if (this.lifetime.signal.aborted)
            return;
        void this.dispose().catch(() => undefined);
        try {
            onError?.(new BotsRecordingError('interrupted'));
        }
        catch (error) {
            console.error('Speech recording error handler failed', error);
        }
    }
    /**
     * Read the live microphone signal.
     * @returns the measured RMS level, or zero outside capture.
     */
    amplitude() {
        if (!this.analyser)
            return 0;
        this.analyser.getFloatTimeDomainData(this.samples);
        let sum = 0;
        for (const sample of this.samples)
            sum += sample * sample;
        return Math.sqrt(sum / this.samples.length);
    }
    /**
     * Identify the input actually acquired by this operation.
     * @returns the audio track's name and device group, or undefined outside capture.
     */
    deviceInfo() {
        const track = this.stream?.getAudioTracks()[0];
        return track ? { label: track.label, groupId: track.getSettings().groupId ?? '' } : undefined;
    }
    /**
     * Finish capture and resample the recording.
     * @param maxDurationSeconds - truncate timer overshoot to the Host limit.
     * @returns one recording after the final MediaRecorder chunk arrives.
     */
    async stop(maxDurationSeconds) {
        const recorder = this.recorder;
        const context = this.context;
        if (!recorder || !context || recorder.state !== 'recording') {
            await this.dispose();
            throw new BotsRecordingError('empty');
        }
        try {
            const stopped = await new Promise(resolve => {
                recorder.onstop = () => { resolve(true); };
                recorder.onerror = () => { resolve(false); };
                recorder.stop();
            });
            this.stream?.getTracks().forEach((track) => { track.stop(); });
            this.stream = undefined;
            this.pcmTap?.disconnect();
            this.lifetime.signal.throwIfAborted();
            let decoded;
            try {
                if (!stopped) throw new BotsRecordingError('interrupted');
                const blob = new Blob(this.chunks, { type: recorder.mimeType });
                if (blob.size === 0) throw new BotsRecordingError('empty');
                decoded = await context.decodeAudioData(await blob.arrayBuffer());
            }
            catch (error) {
                if (this.pcmFrames === 0) throw error;
                decoded = context.createBuffer(1, this.pcmFrames, context.sampleRate);
                const buffer = decoded.getChannelData(0);
                let offset = 0;
                for (const chunk of this.pcm) {
                    buffer.set(chunk, offset);
                    offset += chunk.length;
                }
            }
            this.lifetime.signal.throwIfAborted();
            const offline = new OfflineAudioContext(1, Math.max(1, Math.floor(Math.min(decoded.duration, maxDurationSeconds) * 16000)), 16000);
            const source = offline.createBufferSource();
            source.buffer = decoded;
            source.connect(offline.destination);
            source.start();
            const resampled = await offline.startRendering();
            this.lifetime.signal.throwIfAborted();
            return encodeBotsWave(resampled.getChannelData(0));
        }
        finally {
            await this.dispose();
        }
    }
    /**
     * Release this recording and invalidate pending permission grants.
     * @returns the shared release promise, including any AudioContext close failure.
     */
    dispose() {
        if (!this.disposal) {
            const closing = Promise.withResolvers();
            this.disposal = closing.promise;
            void this.release().then(closing.resolve, closing.reject);
        }
        return this.disposal;
    }
    async release() {
        this.lifetime.abort(new BotsRecordingError('cancelled'));
        if (this.recorder?.state === 'recording')
            this.recorder.stop();
        this.stream?.getTracks().forEach((track) => { track.stop(); });
        this.stream = undefined;
        const context = this.context;
        this.context = undefined;
        this.analyser = undefined;
        this.chunks = [];
        this.pcmTap?.disconnect();
        this.pcmTap = undefined;
        this.pcm = [];
        this.pcmFrames = 0;
        try {
            if (context && context.state !== 'closed')
                await context.close();
        }
        finally {
            this.onDispose();
        }
    }
}

export { BotsRecording, BotsRecordingError, encodeBotsWave, botsAudioBase64 };
