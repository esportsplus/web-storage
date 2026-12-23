// Writes that were called just before, without waiting for them, reach the store within a few microtasks.
// A scan that reads everything at once waits for them, like one that yields after each entry would.
async function turn(): Promise<void> {
    for (let i = 0; i < 4; i++) {
        await undefined;
    }
}


export { turn };
