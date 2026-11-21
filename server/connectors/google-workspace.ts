import { AppError } from '../lib/errors.ts';
import { gapi, googleIdFrom, googleOAuth } from './google.ts';
import { clip, S, type ConnectorDef } from './types.ts';

/* --------------------------------- Sheets --------------------------------- */
const sheetsBase = (ctx: { endpoints: { googleSheets: string } }) => `${ctx.endpoints.googleSheets}/v4/spreadsheets`;

export const sheets: ConnectorDef = {
  key: 'sheets',
  name: 'Google Sheets',
  category: 'Google Workspace',
  description: 'Read, add and update rows in your spreadsheets — leads, orders, inventory, reports.',
  color: '#0F9D58',
  icon: 'Table',
  oauth: googleOAuth(['https://www.googleapis.com/auth/spreadsheets']),
  triggers: [],
  actions: [
    {
      key: 'get_spreadsheet_info',
      title: 'Get spreadsheet info',
      description: 'Get the title and the sheet (tab) names of a spreadsheet. Accepts the spreadsheet URL or id.',
      risk: 'read',
      params: S.object({ spreadsheet: S.string('Spreadsheet URL or id') }, ['spreadsheet']),
      run: async (ctx, p) => {
        const id = googleIdFrom(p.spreadsheet);
        const r = await gapi(ctx, `${sheetsBase(ctx)}/${id}`, { query: { fields: 'properties.title,sheets.properties(title,sheetId,gridProperties)' } });
        return { id, title: r.properties?.title, sheets: (r.sheets ?? []).map((s: any) => ({ name: s.properties.title, rows: s.properties.gridProperties?.rowCount, columns: s.properties.gridProperties?.columnCount })) };
      },
    },
    {
      key: 'read_range',
      title: 'Read cells',
      description: 'Read values from a range in A1 notation, e.g. "Orders!A1:F50" or just "Sheet1".',
      risk: 'read',
      params: S.object({ spreadsheet: S.string('Spreadsheet URL or id'), range: S.string('A1 range, e.g. Sheet1!A1:D20') }, ['spreadsheet', 'range']),
      run: async (ctx, p) => {
        const id = googleIdFrom(p.spreadsheet);
        const r = await gapi(ctx, `${sheetsBase(ctx)}/${id}/values/${encodeURIComponent(String(p.range))}`);
        const rows: string[][] = r.values ?? [];
        return { range: r.range, rowCount: rows.length, rows: rows.slice(0, 200) };
      },
    },
    {
      key: 'append_row',
      title: 'Add a row',
      description: 'Append one row of values to the end of a sheet (e.g. a new lead or order).',
      risk: 'write',
      params: S.object(
        { spreadsheet: S.string('Spreadsheet URL or id'), range: S.string('Sheet name or range, e.g. Leads'), values: S.array({ type: 'string' }, 'Cell values in column order') },
        ['spreadsheet', 'range', 'values'],
      ),
      summarize: (p) => `Add row to ${p.range}: ${clip(Array.isArray(p.values) ? p.values.join(' | ') : p.values, 140)}`,
      run: async (ctx, p) => {
        if (!Array.isArray(p.values) || !p.values.length) throw new AppError(400, 'bad_request', 'values must be a non-empty list.');
        const id = googleIdFrom(p.spreadsheet);
        const r = await gapi(ctx, `${sheetsBase(ctx)}/${id}/values/${encodeURIComponent(String(p.range))}:append`, {
          method: 'POST',
          query: { valueInputOption: 'USER_ENTERED', insertDataOption: 'INSERT_ROWS' },
          json: { values: [p.values.map((v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : v))] },
        });
        return { appended: true, updatedRange: r.updates?.updatedRange, updatedRows: r.updates?.updatedRows };
      },
    },
    {
      key: 'update_range',
      title: 'Update cells',
      description: 'Overwrite a range with new values (rows of cells).',
      risk: 'write',
      params: S.object(
        { spreadsheet: S.string('Spreadsheet URL or id'), range: S.string('A1 range, e.g. Sheet1!B2:C3'), rows: S.array({ type: 'array', items: { type: 'string' } }, 'Rows of cell values') },
        ['spreadsheet', 'range', 'rows'],
      ),
      summarize: (p) => `Update ${p.range} (${Array.isArray(p.rows) ? p.rows.length : 0} rows)`,
      run: async (ctx, p) => {
        if (!Array.isArray(p.rows)) throw new AppError(400, 'bad_request', 'rows must be a list of lists.');
        const id = googleIdFrom(p.spreadsheet);
        const r = await gapi(ctx, `${sheetsBase(ctx)}/${id}/values/${encodeURIComponent(String(p.range))}`, {
          method: 'PUT',
          query: { valueInputOption: 'USER_ENTERED' },
          json: { values: p.rows },
        });
        return { updated: true, updatedCells: r.updatedCells, updatedRange: r.updatedRange };
      },
    },
    {
      key: 'create_spreadsheet',
      title: 'Create a spreadsheet',
      description: 'Create a new spreadsheet, optionally with a header row.',
      risk: 'write',
      params: S.object({ title: S.string('Spreadsheet title'), headers: S.array({ type: 'string' }, 'Optional header row') }, ['title']),
      summarize: (p) => `Create spreadsheet “${clip(p.title, 80)}”`,
      run: async (ctx, p) => {
        const r = await gapi(ctx, sheetsBase(ctx), { method: 'POST', json: { properties: { title: String(p.title) } } });
        if (Array.isArray(p.headers) && p.headers.length) {
          await gapi(ctx, `${sheetsBase(ctx)}/${r.spreadsheetId}/values/A1`, { method: 'PUT', query: { valueInputOption: 'RAW' }, json: { values: [p.headers] } });
        }
        return { id: r.spreadsheetId, url: r.spreadsheetUrl };
      },
    },
  ],
};

/* ---------------------------------- Drive ---------------------------------- */
const driveBase = (ctx: { endpoints: { googleDrive: string } }) => `${ctx.endpoints.googleDrive}/drive/v3`;

export const drive: ConnectorDef = {
  key: 'drive',
  name: 'Google Drive',
  category: 'Google Workspace',
  description: 'Find, read and create files and folders in Google Drive.',
  color: '#1A73E8',
  icon: 'HardDrive',
  oauth: googleOAuth(['https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/drive.file']),
  triggers: [],
  actions: [
    {
      key: 'search_files',
      title: 'Find files',
      description: 'Find files by name or text (e.g. "price list"). Returns id, name, type, link and modified time.',
      risk: 'read',
      params: S.object({ query: S.string('Text to look for in file names or content'), limit: S.integer('Max results (1-25)') }, ['query']),
      run: async (ctx, p) => {
        const q = String(p.query).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        const r = await gapi(ctx, `${driveBase(ctx)}/files`, {
          query: { q: `(name contains '${q}' or fullText contains '${q}') and trashed = false`, pageSize: Math.min(Math.max(Number(p.limit) || 10, 1), 25), fields: 'files(id,name,mimeType,webViewLink,modifiedTime,size)', orderBy: 'modifiedTime desc' },
        });
        return { files: r.files ?? [] };
      },
    },
    {
      key: 'read_file',
      title: 'Read a file',
      description: 'Read the text content of a Google Doc, Sheet (as CSV) or a plain-text file by id or URL (first 20,000 characters).',
      risk: 'read',
      params: S.object({ file: S.string('File URL or id') }, ['file']),
      run: async (ctx, p) => {
        const id = googleIdFrom(p.file);
        const meta = await gapi(ctx, `${driveBase(ctx)}/files/${id}`, { query: { fields: 'id,name,mimeType,size' } });
        let text: string;
        if (String(meta.mimeType).startsWith('application/vnd.google-apps.')) {
          const exportMime = meta.mimeType.includes('spreadsheet') ? 'text/csv' : 'text/plain';
          text = await gapi(ctx, `${driveBase(ctx)}/files/${id}/export`, { query: { mimeType: exportMime }, text: true });
        } else if (/^text\/|json|csv|markdown|xml/.test(String(meta.mimeType))) {
          text = await gapi(ctx, `${driveBase(ctx)}/files/${id}`, { query: { alt: 'media' }, text: true });
        } else {
          throw new AppError(400, 'unsupported', `“${meta.name}” is a ${meta.mimeType} file; only documents, sheets and text files can be read.`);
        }
        return { id, name: meta.name, content: clip(text, 20000) };
      },
    },
    {
      key: 'create_text_file',
      title: 'Create a text file',
      description: 'Create a new plain-text (or Markdown) file in Drive, optionally inside a folder.',
      risk: 'write',
      params: S.object({ name: S.string('File name, e.g. notes.txt'), content: S.string('File content'), folder: S.string('Optional folder URL or id') }, ['name', 'content']),
      summarize: (p) => `Create Drive file “${clip(p.name, 80)}”`,
      run: async (ctx, p) => {
        const boundary = `ah${Date.now().toString(36)}`;
        const metadata = { name: String(p.name), ...(p.folder ? { parents: [googleIdFrom(p.folder)] } : {}) };
        const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${String(p.content)}\r\n--${boundary}--`;
        const r = await gapi(ctx, `${ctx.endpoints.googleDrive}/upload/drive/v3/files`, {
          method: 'POST',
          query: { uploadType: 'multipart', fields: 'id,name,webViewLink' },
          headers: { 'content-type': `multipart/related; boundary=${boundary}` },
          body,
        });
        return { created: true, id: r.id, name: r.name, link: r.webViewLink };
      },
    },
    {
      key: 'create_folder',
      title: 'Create a folder',
      description: 'Create a new folder in Drive.',
      risk: 'write',
      params: S.object({ name: S.string('Folder name'), parent: S.string('Optional parent folder URL or id') }, ['name']),
      summarize: (p) => `Create Drive folder “${clip(p.name, 80)}”`,
      run: async (ctx, p) => {
        const r = await gapi(ctx, `${driveBase(ctx)}/files`, {
          method: 'POST',
          query: { fields: 'id,name,webViewLink' },
          json: { name: String(p.name), mimeType: 'application/vnd.google-apps.folder', ...(p.parent ? { parents: [googleIdFrom(p.parent)] } : {}) },
        });
        return { created: true, id: r.id, name: r.name, link: r.webViewLink };
      },
    },
  ],
};

/* -------------------------------- Calendar -------------------------------- */
const calBase = (ctx: { endpoints: { googleCalendar: string } }) => `${ctx.endpoints.googleCalendar}/calendar/v3`;
const isoOk = (s: unknown) => typeof s === 'string' && !Number.isNaN(new Date(s).getTime());

export const calendar: ConnectorDef = {
  key: 'calendar',
  name: 'Google Calendar',
  category: 'Google Workspace',
  description: 'See what is coming up, book meetings and send invites.',
  color: '#4285F4',
  icon: 'CalendarDays',
  oauth: googleOAuth(['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.readonly']),
  triggers: [],
  actions: [
    {
      key: 'list_events',
      title: 'List upcoming events',
      description: 'List events in a time window (defaults to the next 7 days) from the primary calendar.',
      risk: 'read',
      params: S.object({ time_min: S.string('Start of window, ISO 8601'), time_max: S.string('End of window, ISO 8601'), limit: S.integer('Max events (1-50)') }),
      run: async (ctx, p) => {
        const min = isoOk(p.time_min) ? new Date(p.time_min).toISOString() : new Date().toISOString();
        const max = isoOk(p.time_max) ? new Date(p.time_max).toISOString() : new Date(Date.now() + 7 * 864e5).toISOString();
        const r = await gapi(ctx, `${calBase(ctx)}/calendars/primary/events`, {
          query: { timeMin: min, timeMax: max, singleEvents: 'true', orderBy: 'startTime', maxResults: Math.min(Math.max(Number(p.limit) || 20, 1), 50) },
        });
        return {
          events: (r.items ?? []).map((e: any) => ({
            id: e.id,
            summary: e.summary,
            start: e.start?.dateTime || e.start?.date,
            end: e.end?.dateTime || e.end?.date,
            location: e.location,
            attendees: (e.attendees ?? []).map((a: any) => a.email),
            link: e.htmlLink,
          })),
        };
      },
    },
    {
      key: 'create_event',
      title: 'Create an event',
      description: 'Create a calendar event. Attendees receive an email invite.',
      risk: 'external',
      params: S.object(
        {
          summary: S.string('Event title'),
          start: S.string('Start time, ISO 8601 with offset, e.g. 2026-03-12T15:00:00+05:30'),
          end: S.string('End time, ISO 8601'),
          description: S.string('Description / agenda'),
          attendees: S.array({ type: 'string' }, 'Attendee email addresses'),
          location: S.string('Location or video link'),
        },
        ['summary', 'start', 'end'],
      ),
      summarize: (p) => `Create event “${clip(p.summary, 80)}” at ${p.start}${Array.isArray(p.attendees) && p.attendees.length ? ` (invite ${p.attendees.length})` : ''}`,
      run: async (ctx, p) => {
        if (!isoOk(p.start) || !isoOk(p.end)) throw new AppError(400, 'bad_request', 'start and end must be valid ISO 8601 date-times.');
        if (new Date(p.end) <= new Date(p.start)) throw new AppError(400, 'bad_request', 'The event must end after it starts.');
        const r = await gapi(ctx, `${calBase(ctx)}/calendars/primary/events`, {
          method: 'POST',
          query: { sendUpdates: Array.isArray(p.attendees) && p.attendees.length ? 'all' : 'none' },
          json: {
            summary: p.summary,
            description: p.description,
            location: p.location,
            start: { dateTime: new Date(p.start).toISOString() },
            end: { dateTime: new Date(p.end).toISOString() },
            attendees: Array.isArray(p.attendees) ? p.attendees.map((email: string) => ({ email })) : undefined,
          },
        });
        return { created: true, id: r.id, link: r.htmlLink };
      },
    },
    {
      key: 'cancel_event',
      title: 'Cancel an event',
      description: 'Delete an event from the calendar (attendees are notified).',
      risk: 'external',
      params: S.object({ event_id: S.string('Event id') }, ['event_id']),
      summarize: (p) => `Cancel calendar event ${p.event_id}`,
      run: async (ctx, p) => {
        await gapi(ctx, `${calBase(ctx)}/calendars/primary/events/${encodeURIComponent(String(p.event_id))}`, { method: 'DELETE', query: { sendUpdates: 'all' }, text: true });
        return { cancelled: true };
      },
    },
  ],
};
