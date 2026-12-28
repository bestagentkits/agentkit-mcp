import { createServer } from './server.js';
import { fileJournal } from './store.js';

const server = createServer({ journal: fileJournal(process.env.JOURNAL ?? 'school.jsonl') });
server.listen(Number(process.env.PORT ?? 8090), () => console.log(`Open on port ${server.address().port}`));
