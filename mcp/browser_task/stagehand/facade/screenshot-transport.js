const SCREENSHOT_BUDGET_FLAG = "--max-screenshot-base64-bytes=";
export function screenshotBase64BudgetFromArgs(args) {
    const value = args.find((arg)=>arg.startsWith(SCREENSHOT_BUDGET_FLAG));
    if (value === undefined) return undefined;
    const budget = Number(value.slice(SCREENSHOT_BUDGET_FLAG.length));
    if (!Number.isSafeInteger(budget) || budget < 1_024) {
        throw new Error(`${SCREENSHOT_BUDGET_FLAG} must be an integer of at least 1024.`);
    }
    return budget;
}
export const MAX_SCREENSHOT_SIDE_PX = 2000;
export async function captureScreenshotWithinBase64Budget(capture, requested, maxBase64Bytes, maxSidePx = MAX_SCREENSHOT_SIDE_PX) {
    const attempts = screenshotAttempts(requested);
    for (const [index, options] of attempts.entries()){
        const image = await capture(options);
        if (Buffer.byteLength(image.data, "utf8") > maxBase64Bytes) continue;
        const size = imageDimensions(image);
        const tooLarge = size !== undefined && Math.max(size.width, size.height) > maxSidePx;
        if (!tooLarge) {
            return {
                image,
                options,
                adjusted: index > 0 || !sameOptions(options, requested)
            };
        }
    }
    throw new Error(`Screenshot exceeds the ${maxBase64Bytes}-byte MCP transport budget or the ${maxSidePx}px side limit after compressed viewport retries.`);
}
export function imageDimensions(image) {
    const bytes = Buffer.from(image.data, "base64");
    if (image.mimeType === "image/png") {
        if (bytes.length < 24 || bytes.toString("ascii", 1, 4) !== "PNG") return undefined;
        return {
            width: bytes.readUInt32BE(16),
            height: bytes.readUInt32BE(20)
        };
    }
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
    let offset = 2;
    while(offset + 9 <= bytes.length){
        if (bytes[offset] !== 0xff) return undefined;
        const marker = bytes[offset + 1];
        if (marker === 0xd8 || marker >= 0xd0 && marker <= 0xd7 || marker === 0x01) {
            offset += 2;
            continue;
        }
        const length = bytes.readUInt16BE(offset + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return {
                height: bytes.readUInt16BE(offset + 5),
                width: bytes.readUInt16BE(offset + 7)
            };
        }
        offset += 2 + length;
    }
    return undefined;
}
function screenshotAttempts(requested) {
    const initial = {
        fullPage: requested.fullPage ?? false,
        type: requested.type ?? "jpeg",
        ...requested.type === "png" ? {} : {
            quality: requested.quality ?? 40
        }
    };
    const maxFallbackQuality = requested.type === "png" ? 40 : requested.quality ?? 40;
    const attempts = [
        initial,
        {
            fullPage: false,
            type: "jpeg",
            quality: Math.min(maxFallbackQuality, 40)
        },
        {
            fullPage: false,
            type: "jpeg",
            quality: Math.min(maxFallbackQuality, 25)
        },
        {
            fullPage: false,
            type: "jpeg",
            quality: Math.min(maxFallbackQuality, 10)
        }
    ];
    return attempts.filter((candidate, index)=>attempts.findIndex((other)=>sameOptions(candidate, other)) === index);
}
function sameOptions(left, right) {
    return left.fullPage === right.fullPage && left.type === right.type && left.quality === right.quality;
}
