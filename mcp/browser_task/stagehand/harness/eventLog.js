export function isStreamDeltaEventType(type) {
    return type === "stream_event" || /(?:^|[-_.:])(?:delta|update|updated|partial|chunk)$/iu.test(type);
}
export function isLifecycleBoundaryEventType(type) {
    return /(?:^|[-_.:])(?:start|started|begin|end|ended|stop|stopped)$/iu.test(type);
}
export function harnessEventLogLevel(type, classification = {}) {
    if (classification.isError) return 1;
    if (isStreamDeltaEventType(type)) return undefined;
    if (isLifecycleBoundaryEventType(type) && !classification.hasContent) return undefined;
    return 2;
}
