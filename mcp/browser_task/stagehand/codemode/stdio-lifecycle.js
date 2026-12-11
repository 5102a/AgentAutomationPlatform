export const STDIO_SHUTDOWN_GRACE_MS = 5_000;
export async function closeCodeModeStdio(resources, timeoutMs = STDIO_SHUTDOWN_GRACE_MS) {
    let timeout;
    const cleanup = Promise.allSettled(resources.map((resource)=>Promise.resolve().then(()=>resource.close()))).then((results)=>results.every((result)=>result.status === "fulfilled"));
    const deadline = new Promise((resolve)=>{
        timeout = setTimeout(()=>resolve(false), timeoutMs);
        timeout.unref();
    });
    try {
        return await Promise.race([
            cleanup,
            deadline
        ]);
    } finally{
        if (timeout) clearTimeout(timeout);
    }
}
