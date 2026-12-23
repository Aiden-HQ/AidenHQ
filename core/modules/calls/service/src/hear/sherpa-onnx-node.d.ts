// The part of sherpa-onnx's addon that words.ts uses; the package has no types of its own.
declare module "sherpa-onnx-node" {
  type Stream = { acceptWaveform(x: { sampleRate: number; samples: Float32Array }): void };
  const sherpa: {
    OfflineRecognizer: new (config: object) => { createStream(): Stream; decodeAsync(s: Stream): Promise<{ text: string }> };
    Vad: new (config: object, seconds: number) => {
      acceptWaveform(samples: Float32Array): void;
      isEmpty(): boolean;
      isDetected(): boolean;
      front(external?: boolean): { start: number; samples: Float32Array };
      pop(): void;
    };
  };
  export default sherpa;
}
