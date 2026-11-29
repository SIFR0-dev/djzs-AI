/** Kept out of src/index.ts on purpose: workerd treats every named export of the entry module as an entrypoint, and a string export stops the Worker from starting at all. */
export const WORKER_VERSION = "1.0.0";
