export function buildAllowlistedEnv(source = process.env) {
    const env = {};
    for (const [key, value] of Object.entries(source)){
        if (/^(STAGEHAND_|BROWSERBASE_)/.test(key) && value) {
            env[key] = value;
        }
    }
    return env;
}
