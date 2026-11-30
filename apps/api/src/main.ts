import { createApp } from './app.js';
import { parseApiPort } from './port.js';

const port = parseApiPort(process.env.CONGELATOR_API_PORT);
const app = await createApp();
await app.listen(port, '127.0.0.1');
console.log(`Congelator API listening at ${await app.getUrl()}`);
