import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

afterEach(() => cleanup());

// jsdom has no media: minimal stubs so components that touch MediaStream / play() can render.
class FakeMediaStream { constructor(public tracks: unknown[] = []) {} getTracks() { return this.tracks; } }
(globalThis as unknown as { MediaStream: unknown }).MediaStream = FakeMediaStream;
HTMLMediaElement.prototype.play = function play() { return Promise.resolve(); };
