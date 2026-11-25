export class HarnessAdapterError extends Error {
    constructor(message, options){
        super(message, options);
        this.name = "HarnessAdapterError";
    }
}
