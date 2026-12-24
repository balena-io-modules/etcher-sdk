/*
 * Copyright 2026 balena.io
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *    http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { expect } from 'chai';
import { createHash, randomBytes } from 'crypto';
import { promises as fs } from 'fs';

import { sourceDestination, sparseStream } from '../lib';
import { withTmpFile } from '../lib/tmp';

const BLOCK_SIZE = 4096;

type BlockRange = [number, number]; // inclusive, in blocks

function createBmap(image: Buffer, ranges: BlockRange[]): string {
	const sha256 = (data: Buffer | string) =>
		createHash('sha256').update(data).digest('hex');
	const xml = (checksum: string) => `<?xml version="1.0" ?>
<bmap version="2.0">
<ImageSize> ${image.length} </ImageSize>
<BlockSize> ${BLOCK_SIZE} </BlockSize>
<BlocksCount> ${Math.ceil(image.length / BLOCK_SIZE)} </BlocksCount>
<MappedBlocksCount> ${ranges.reduce(
		(sum, [a, b]) => sum + b - a + 1,
		0,
	)} </MappedBlocksCount>
<ChecksumType> sha256 </ChecksumType>
<BmapFileChecksum> ${checksum} </BmapFileChecksum>
<BlockMap>
${ranges
	.map(
		([a, b]) =>
			`<Range chksum="${sha256(
				image.subarray(a * BLOCK_SIZE, (b + 1) * BLOCK_SIZE),
			)}"> ${a}-${b} </Range>`,
	)
	.join('\n')}
</BlockMap>
</bmap>
`;
	return xml(sha256(xml('0'.repeat(64))));
}

/** Creates an uncompressed zip archive (CRCs are left empty, yauzl ignores them) */
function createZip(files: Array<[string, Buffer]>): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const [path, data] of files) {
		const name = Buffer.from(path);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(name.length, 26);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt32LE(data.length, 20);
		central.writeUInt32LE(data.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(offset, 42);
		locals.push(local, name, data);
		centrals.push(central, name);
		offset += local.length + name.length + data.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files.length, 8);
	end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}

/** Random data in the mapped ranges, zeroes elsewhere */
function createImage(size: number, ranges: BlockRange[]): Buffer {
	const image = Buffer.alloc(size);
	for (const [a, b] of ranges) {
		const start = a * BLOCK_SIZE;
		const end = Math.min((b + 1) * BLOCK_SIZE, size);
		randomBytes(end - start).copy(image, start);
	}
	return image;
}

/** An in memory destination with slow writes, like an SD card */
class SlowDestination extends sourceDestination.SourceDestination {
	constructor(public readonly data: Buffer) {
		super();
	}

	public async write(
		buffer: Buffer,
		bufferOffset: number,
		length: number,
		fileOffset: number,
	) {
		await new Promise((resolve) => setTimeout(resolve, 5));
		buffer.copy(this.data, fileOffset, bufferOffset, bufferOffset + length);
		return { bytesWritten: length, buffer };
	}
}

async function withBmapSource(
	image: Buffer,
	ranges: BlockRange[],
	fn: (source: sourceDestination.ZipSource) => Promise<void>,
) {
	await withTmpFile({ keepOpen: false, postfix: '.zip' }, async ({ path }) => {
		await fs.writeFile(
			path,
			createZip([
				['test.img', image],
				['.meta/image.bmap', Buffer.from(createBmap(image, ranges))],
			]),
		);
		const source = new sourceDestination.ZipSource(
			new sourceDestination.File({ path }),
		);
		await source.open();
		try {
			await fn(source);
		} finally {
			await source.close();
		}
	});
}

describe('bmap', function () {
	this.timeout(20000);

	it('should not corrupt data when several ranges share a buffer', async () => {
		// Each 1MiB buffer contains parts of several ranges
		const ranges: BlockRange[] = [];
		for (let start = 0; start < 20 * 256 - 80; start += 80) {
			ranges.push([start, start + 76]);
		}
		const image = createImage(20 * 1024 ** 2, ranges);
		await withBmapSource(image, ranges, async (source) => {
			const destination = new SlowDestination(Buffer.alloc(image.length));
			const input = await source.createSparseReadStream({
				alignment: 512,
				numBuffers: 2,
			});
			const output = new sparseStream.SparseWriteStream({
				destination,
				highWaterMark: 1,
			});
			await new Promise((resolve, reject) => {
				input.on('error', reject);
				output.on('error', reject);
				output.on('finish', resolve);
				input.pipe(output);
			});
			expect(destination.data.equals(image)).to.equal(true);
		});
	});

	it('should not map data past the end of the image', async () => {
		const ranges: BlockRange[] = [
			[0, 1],
			[4, 6],
		];
		const size = 6 * BLOCK_SIZE + 2048;
		await withBmapSource(createImage(size, ranges), ranges, async (source) => {
			const { blocks, blockmappedSize } = await source.getMetadata();
			expect(blocks?.map((b) => b.blocks)).to.deep.equal([
				[{ offset: 0, length: 2 * BLOCK_SIZE }],
				[{ offset: 4 * BLOCK_SIZE, length: 2 * BLOCK_SIZE + 2048 }],
			]);
			expect(blockmappedSize).to.equal(4 * BLOCK_SIZE + 2048);
		});
	});
});
