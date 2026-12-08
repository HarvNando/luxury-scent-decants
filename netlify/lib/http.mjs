// Small HTTP helpers that mimic Laravel's JSON responses.

export class HttpError extends Error {
  constructor(status, body) {
    super(body?.message || 'Error');
    this.status = status;
    this.body = body;
  }
}

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function abort(status, message) {
  throw new HttpError(status, { message });
}

// Laravel-style 422: { message, errors: { field: [msg] } }
export function validationError(errors) {
  const fields = Object.keys(errors);
  const first = errors[fields[0]][0];
  const extra = fields.length - 1;
  const message = extra > 0 ? `${first} (and ${extra} more error${extra > 1 ? 's' : ''})` : first;
  throw new HttpError(422, { message, errors });
}

// Laravel LengthAwarePaginator JSON shape.
export function paginate({ data, total, page, perPage, path }) {
  const lastPage = Math.max(1, Math.ceil(total / perPage));
  const from = total === 0 ? null : (page - 1) * perPage + 1;
  const to = total === 0 ? null : from + data.length - 1;
  const pageUrl = (p) => `${path}?page=${p}`;
  return {
    current_page: page,
    data,
    first_page_url: pageUrl(1),
    from,
    last_page: lastPage,
    last_page_url: pageUrl(lastPage),
    next_page_url: page < lastPage ? pageUrl(page + 1) : null,
    path,
    per_page: perPage,
    prev_page_url: page > 1 ? pageUrl(page - 1) : null,
    to,
    total,
  };
}

export function pageParams(url, defaultPerPage) {
  const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
  const perPage = Math.min(100, Math.max(1, parseInt(url.searchParams.get('per_page') || String(defaultPerPage), 10) || defaultPerPage));
  return { page, perPage, offset: (page - 1) * perPage };
}

// Reads ?key=a,b or ?key[]=a&key[]=b the way the Laravel controllers did.
export function listParam(url, key) {
  const arr = url.searchParams.getAll(`${key}[]`);
  if (arr.length) return arr.filter(Boolean);
  const v = url.searchParams.get(key);
  if (!v) return [];
  return v.split(',').filter(Boolean);
}

export function filled(url, key) {
  const v = url.searchParams.get(key) ?? url.searchParams.getAll(`${key}[]`)[0];
  return v !== undefined && v !== null && String(v).trim() !== '';
}
