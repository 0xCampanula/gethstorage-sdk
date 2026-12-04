import fs from 'fs';

export function assertArgument(
    check: boolean,
    message: string,
    name: string,
    value: unknown
): asserts check {
    if (!check) {
        const error = new Error(message) as Error & { code?: string; argument?: string; value?: unknown };
        error.code = "INVALID_ARGUMENT";
        error.argument = name;
        error.value = value;
        throw error;
    }
}

export class NodeFile {
    isNodeJs: boolean;

    filePath: string;
    type: string;
    size: number;
    start: number;
    end: number;

    constructor(filePath: string, start: number = 0, end: number = 0, type: string = '') {
        this.isNodeJs = true;
        this.filePath = filePath;
        this.type = type;

        assertArgument(fs.existsSync(filePath), "invalid file path", "file", filePath);
        const stat = fs.statSync(filePath);
        assertArgument(stat.size > 0, "file is empty (0 bytes), nothing to upload", "file", filePath);
        // An out-of-range start must fail loudly: clamping it would silently upload
        // a different (shorter) byte range and still report success.
        assertArgument(
            start >= 0 && start < stat.size,
            `invalid slice range: start ${start} is out of range [0, ${stat.size})`,
            "file", { start, end }
        );
        this.start = start;
        this.end = end == 0 ? stat.size : Math.min(end, stat.size);
        assertArgument(
            this.end > this.start,
            `invalid slice range: end ${this.end} must be greater than start ${this.start}`,
            "file", { start, end }
        );
        this.size = this.end - this.start;
        assertArgument(this.size > 0, "invalid slice range: start exceeds file size", "file", this.size);
    }

    /**
     * Slice by absolute file offsets, matching the start/end fields and the
     * size semantics of the instance (size = end - start, i.e. slice length).
     * A NodeFile created with start = 0 behaves exactly as before.
     */
    slice(start: number, end: number): NodeFile {
        assertArgument(
            start >= this.start && start < end && end <= this.end,
            "invalid slice range", "file", { start, end }
        );
        return new NodeFile(this.filePath, start, end, this.type);
    }

    async arrayBuffer(): Promise<ArrayBuffer> {
        const start = this.start;
        const length = this.end - this.start;

        const arrayBuffer = new ArrayBuffer(length);
        if (length === 0) return arrayBuffer;
        const uint8Array = new Uint8Array(arrayBuffer);

        const fd = fs.openSync(this.filePath, 'r');
        try {
            // readSync may return fewer bytes than requested; keep reading until
            // the range is complete or the file ends (EOF).
            let offset = 0;
            while (offset < length) {
                const bytesRead = fs.readSync(fd, uint8Array, offset, length - offset, start + offset);
                if (bytesRead <= 0) break; // EOF: file shrank since construction
                offset += bytesRead;
            }
            // Short read: honour the bytes actually available.
            if (offset < length) {
                return uint8Array.buffer.slice(0, offset);
            }
            return arrayBuffer;
        } finally {
            fs.closeSync(fd);
        }
    }

    async text(): Promise<string> {
        const buffer = await this.arrayBuffer();
        return new TextDecoder().decode(buffer);
    }
}
