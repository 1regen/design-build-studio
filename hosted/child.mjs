import {pathToFileURL} from 'node:url';

process.once('disconnect', () => process.exit(0));
await import(pathToFileURL(process.argv[2]));
