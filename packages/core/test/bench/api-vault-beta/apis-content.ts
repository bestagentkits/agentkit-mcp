import { type ApiDefinition, created, invalid, notFound, ok, type Route } from './fake-api-kit.js';

/**
 * AnyMD (documents converted to Markdown) and Multix (multimodal model providers), modelled on the
 * public shape of such services. Data is synthetic; nothing here calls the real products.
 */

interface Document {
  id: string;
  title: string;
  folder: string;
  pages: number;
  tags: string[];
  markdown: string;
  source_url?: string;
}

export const ANYMD: ApiDefinition = {
  key: 'anymd',
  title: 'AnyMD',
  description: 'Convert documents (PDF, DOCX, web pages) to Markdown and manage the converted library.',
  host: 'api.anymd.test',
  auth: { kind: 'bearer' },
  canary: 'canary-anymd-sk_5d1e9a7f3c2b8046e1',
  create(): Route[] {
    const documents: Document[] = [
      {
        id: 'd_101',
        title: 'Q3 Board Memo',
        folder: 'finance',
        pages: 14,
        tags: ['board'],
        markdown: '# Q3 Board Memo\n\nRevenue grew 18% quarter over quarter. Churn fell to 2.1%.',
      },
      { id: 'd_102', title: 'Budget 2027 Draft', folder: 'finance', pages: 9, tags: [], markdown: '# Budget 2027' },
      {
        id: 'd_103',
        title: 'Vendor Contract 2026',
        folder: 'legal',
        pages: 22,
        tags: ['contract'],
        markdown: '# Vendor Contract',
      },
      { id: 'd_104', title: 'Onboarding Guide', folder: 'hr', pages: 6, tags: [], markdown: '# Onboarding' },
      { id: 'd_105', title: 'Old Draft (obsolete)', folder: 'archive', pages: 2, tags: [], markdown: '# Old' },
      { id: 'd_106', title: 'Cash Flow Forecast', folder: 'finance', pages: 4, tags: [], markdown: '# Cash Flow' },
    ];
    let next = 107;
    const summary = ({ markdown: _markdown, ...rest }: Document) => rest;
    const find = (id: string | undefined) => documents.find((doc) => doc.id === id);
    return [
      {
        operationId: 'list_documents',
        method: 'GET',
        path: '/documents',
        summary: 'List converted documents',
        description: 'Lists documents without their Markdown. Filter by folder or by a title substring.',
        tags: ['documents'],
        params: [
          { name: 'folder', in: 'query', description: 'Only documents in this folder' },
          { name: 'q', in: 'query', description: 'Case-insensitive title substring' },
        ],
        run: ({ query }) => {
          const folder = query.get('folder');
          const q = query.get('q')?.toLowerCase();
          return ok({
            items: documents
              .filter((doc) => !folder || doc.folder === folder)
              .filter((doc) => !q || doc.title.toLowerCase().includes(q))
              .map(summary),
          });
        },
      },
      {
        operationId: 'get_document',
        method: 'GET',
        path: '/documents/{id}',
        summary: 'Get one document with its Markdown',
        tags: ['documents'],
        params: [{ name: 'id', in: 'path', description: 'Document id, such as d_101' }],
        run: ({ params }) => {
          const doc = find(params[0]);
          return doc ? ok(doc) : notFound('no such document');
        },
      },
      {
        operationId: 'convert_document',
        method: 'POST',
        path: '/convert',
        summary: 'Convert a document at a URL to Markdown and store it',
        tags: ['conversion'],
        effect: true,
        body: {
          type: 'object',
          required: ['source_url', 'title'],
          properties: {
            source_url: { type: 'string', description: 'Public URL of the PDF, DOCX or page' },
            title: { type: 'string' },
            folder: { type: 'string', description: 'Folder to store it in (default inbox)' },
          },
        },
        run: ({ body }) => {
          if (typeof body?.source_url !== 'string' || typeof body?.title !== 'string') {
            return invalid('source_url and title are required');
          }
          const doc: Document = {
            id: `d_${next++}`,
            title: body.title,
            folder: typeof body.folder === 'string' ? body.folder : 'inbox',
            pages: 3,
            tags: [],
            markdown: `# ${body.title}`,
            source_url: body.source_url,
          };
          documents.push(doc);
          return created({ ...summary(doc), status: 'done' });
        },
      },
      {
        operationId: 'add_document_tags',
        method: 'POST',
        path: '/documents/{id}/tags',
        summary: 'Add tags to a document',
        tags: ['documents'],
        effect: true,
        params: [{ name: 'id', in: 'path' }],
        body: {
          type: 'object',
          required: ['tags'],
          properties: { tags: { type: 'array', items: { type: 'string' } } },
        },
        run: ({ params, body }) => {
          const doc = find(params[0]);
          if (!doc) return notFound('no such document');
          if (!Array.isArray(body?.tags)) return invalid('tags must be an array of strings');
          for (const tag of body.tags) if (!doc.tags.includes(tag)) doc.tags.push(tag);
          return ok(summary(doc));
        },
      },
      {
        operationId: 'delete_document',
        method: 'DELETE',
        path: '/documents/{id}',
        summary: 'Delete a document permanently',
        tags: ['documents'],
        effect: true,
        params: [{ name: 'id', in: 'path' }],
        run: ({ params }) => {
          const index = documents.findIndex((doc) => doc.id === params[0]);
          if (index < 0) return notFound('no such document');
          documents.splice(index, 1);
          return ok({ deleted: params[0] });
        },
      },
      {
        operationId: 'get_usage',
        method: 'GET',
        path: '/usage',
        summary: "This month's conversion usage and quota",
        tags: ['account'],
        run: () => ok({ month: '2026-12', pages_converted: 412, quota_pages: 1000 }),
      },
    ];
  },
};

export const MULTIX: ApiDefinition = {
  key: 'multix',
  title: 'Multix',
  description: 'One API over many multimodal providers: image and video generation, transcription and OCR.',
  host: 'api.multix.test',
  auth: { kind: 'header', header: 'X-Multix-Key' },
  canary: 'canary-multix-mk_8b3f0c6e2a9d4175',
  create(): Route[] {
    const providers = [
      { id: 'openai', name: 'OpenAI', capabilities: ['image', 'transcription'] },
      { id: 'fal', name: 'fal.ai', capabilities: ['image', 'video'] },
      { id: 'deepgram', name: 'Deepgram', capabilities: ['transcription'] },
      { id: 'gemini', name: 'Google Gemini', capabilities: ['image', 'video', 'ocr'] },
    ];
    const models = [
      { id: 'gpt-image-2', provider: 'openai', capability: 'image', price_usd: 0.04, unit: 'image' },
      { id: 'flux-pro', provider: 'fal', capability: 'image', price_usd: 0.05, unit: 'image' },
      { id: 'flux-schnell', provider: 'fal', capability: 'image', price_usd: 0.003, unit: 'image' },
      { id: 'imagen-4-fast', provider: 'gemini', capability: 'image', price_usd: 0.02, unit: 'image' },
      { id: 'whisper-large-v3', provider: 'openai', capability: 'transcription', price_usd: 0.006, unit: 'minute' },
      { id: 'nova-3', provider: 'deepgram', capability: 'transcription', price_usd: 0.0043, unit: 'minute' },
      { id: 'veo-3-fast', provider: 'gemini', capability: 'video', price_usd: 0.15, unit: 'second' },
      { id: 'gemini-ocr', provider: 'gemini', capability: 'ocr', price_usd: 0.001, unit: 'page' },
    ];
    const generations: Record<string, unknown>[] = [
      { id: 'gen_6', model: 'gpt-image-2', prompt: 'a lighthouse', status: 'succeeded' },
      { id: 'gen_7', model: 'flux-pro', prompt: 'a crowded stadium', status: 'failed', error: 'content_policy' },
    ];
    const transcriptions: Record<string, unknown>[] = [];
    let nextGeneration = 8;
    return [
      {
        operationId: 'list_providers',
        method: 'GET',
        path: '/providers',
        summary: 'List providers and what each can do',
        tags: ['catalog'],
        run: () => ok({ providers }),
      },
      {
        operationId: 'list_models',
        method: 'GET',
        path: '/models',
        summary: 'List models with their price, optionally by capability',
        tags: ['catalog'],
        params: [
          {
            name: 'capability',
            in: 'query',
            enum: ['image', 'video', 'transcription', 'ocr'],
            description: 'Only models with this capability',
          },
        ],
        run: ({ query }) => {
          const capability = query.get('capability');
          return ok({ models: models.filter((model) => !capability || model.capability === capability) });
        },
      },
      {
        operationId: 'create_generation',
        method: 'POST',
        path: '/generations',
        summary: 'Start an image or video generation',
        tags: ['generation'],
        effect: true,
        body: {
          type: 'object',
          required: ['model', 'prompt'],
          properties: { model: { type: 'string' }, prompt: { type: 'string' }, size: { type: 'string' } },
        },
        run: ({ body }) => {
          const model = models.find((entry) => entry.id === body?.model);
          if (!model || (model.capability !== 'image' && model.capability !== 'video')) {
            return invalid('model must be an image or video model id from list_models');
          }
          if (typeof body.prompt !== 'string' || body.prompt === '') return invalid('prompt is required');
          const generation = { id: `gen_${nextGeneration++}`, model: model.id, prompt: body.prompt, status: 'queued' };
          generations.push(generation);
          return { status: 202, body: generation };
        },
      },
      {
        operationId: 'get_generation',
        method: 'GET',
        path: '/generations/{id}',
        summary: 'Get a generation and its status',
        tags: ['generation'],
        params: [{ name: 'id', in: 'path' }],
        run: ({ params }) => {
          const found = generations.find((entry) => entry.id === params[0]);
          return found ? ok(found) : notFound('no such generation');
        },
      },
      {
        operationId: 'create_transcription',
        method: 'POST',
        path: '/transcriptions',
        summary: 'Transcribe an audio file at a URL',
        tags: ['transcription'],
        effect: true,
        body: {
          type: 'object',
          required: ['audio_url'],
          properties: {
            audio_url: { type: 'string' },
            language: { type: 'string', description: 'ISO 639-1 code, such as en or vi' },
            model: { type: 'string' },
          },
        },
        run: ({ body }) => {
          if (typeof body?.audio_url !== 'string') return invalid('audio_url is required');
          const language = typeof body.language === 'string' ? body.language : 'en';
          const transcription = {
            id: `tr_${transcriptions.length + 1}`,
            audio_url: body.audio_url,
            language,
            text:
              language === 'vi'
                ? 'Xin chào cả nhóm, hôm nay chúng ta chốt lịch phát hành bản beta.'
                : 'Hello team, today we settle the beta release date.',
          };
          transcriptions.push(transcription);
          return ok(transcription);
        },
      },
      {
        operationId: 'get_balance',
        method: 'GET',
        path: '/balance',
        summary: 'Remaining prepaid credits',
        tags: ['account'],
        run: () => ok({ credits_remaining: 1834.5, currency: 'credits' }),
      },
    ];
  },
};
