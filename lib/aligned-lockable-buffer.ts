import { getAlignedBuffer } from '@ronomon/direct-io';
import RWMutex = require('rwmutex');

export interface AlignedLockableBuffer extends Buffer {
	alignment: number;
	lock: () => Promise<() => void>;
	rlock: () => Promise<() => void>;
	slice: (start?: number, end?: number) => AlignedLockableBuffer;
}

function alignedLockableBufferSlice(
	this: AlignedLockableBuffer,
	start?: number,
	end?: number,
) {
	const slice = Buffer.prototype.slice.call(this, start, end);
	return attachMutex(slice, this.alignment, this.lock, this.rlock);
}

function attachMutex(
	buf: Buffer,
	alignment: number,
	lock: () => Promise<() => void>,
	rlock: () => Promise<() => void>,
): AlignedLockableBuffer {
	const buffer = buf as AlignedLockableBuffer;
	buffer.alignment = alignment;
	buffer.lock = lock;
	buffer.rlock = rlock;
	buffer.slice = alignedLockableBufferSlice;
	return buffer;
}

export function createBuffer(
	size: number,
	alignment: number,
): AlignedLockableBuffer {
	const mutex = new RWMutex();
	return attachMutex(
		getAlignedBuffer(size, alignment),
		alignment,
		mutex.lock.bind(mutex),
		mutex.rlock.bind(mutex),
	);
}

export function isAlignedLockableBuffer(
	buffer: Buffer,
): buffer is AlignedLockableBuffer {
	return 'rlock' in buffer;
}

export class AlignedReadableState {
	constructor(
		private bufferSize: number,
		private alignment: number,
	) {}

	/**
	 * @summary Returns a new buffer on each call
	 *
	 * Buffers must not be recycled: they are only locked while they are being filled or written, not while
	 * they are queued in the streams. A recycled buffer could be overwritten before it has been written, for
	 * example between writing chunks when a buffer is split because it contains several blockmap ranges.
	 */
	public getCurrentBuffer(): AlignedLockableBuffer {
		return createBuffer(this.bufferSize, this.alignment);
	}
}
