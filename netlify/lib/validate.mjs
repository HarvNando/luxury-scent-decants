// Minimal port of the Laravel validation rules this API uses.
// Rules: required, nullable, string, email, numeric, integer, boolean, array,
// uuid, min:n, max:n, in:a,b,c, confirmed.
import { validationError } from './http.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function label(field) {
  return field.replace(/_/g, ' ');
}

function isEmpty(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);
}

function isBool(v) {
  return [true, false, 0, 1, '0', '1', 'true', 'false'].includes(v);
}

export function toBool(v) {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function get(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function set(obj, path, value) {
  const keys = path.split('.');
  let o = obj;
  keys.slice(0, -1).forEach((k) => {
    if (o[k] == null || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  });
  o[keys[keys.length - 1]] = value;
}

// Expands "items.*.qty" into "items.0.qty", "items.1.qty", ...
function expand(data, field) {
  if (!field.includes('*')) return [field];
  const [head, ...rest] = field.split('.*');
  const arr = get(data, head);
  if (!Array.isArray(arr)) return [];
  return arr.flatMap((_, i) => expand(data, `${head}.${i}${rest.join('.*')}`));
}

export function validate(data, rules) {
  data = data && typeof data === 'object' ? data : {};
  const errors = {};
  const out = {};
  const add = (f, m) => {
    (errors[f] ||= []).push(m);
  };

  for (const [pattern, ruleStr] of Object.entries(rules)) {
    const list = ruleStr.split('|');
    for (const field of expand(data, pattern)) {
      const value = get(data, field);
      const name = label(field.split('.').pop());
      const nullable = list.includes('nullable');
      const isNumeric = list.includes('numeric') || list.includes('integer');
      const isArray = list.includes('array');

      if (isEmpty(value)) {
        if (list.includes('required')) add(field, `The ${name} field is required.`);
        else if (value !== undefined && nullable) set(out, field, null);
        continue;
      }

      let failed = false;
      for (const rule of list) {
        const [r, arg] = rule.split(':');
        if (failed) break;
        switch (r) {
          case 'string':
            if (typeof value !== 'string') { add(field, `The ${name} field must be a string.`); failed = true; }
            break;
          case 'email':
            if (typeof value !== 'string' || !EMAIL_RE.test(value)) { add(field, `The ${name} field must be a valid email address.`); failed = true; }
            break;
          case 'uuid':
            if (typeof value !== 'string' || !UUID_RE.test(value)) { add(field, `The ${name} field must be a valid UUID.`); failed = true; }
            break;
          case 'numeric':
            if (value === '' || isNaN(Number(value)) || typeof value === 'boolean') { add(field, `The ${name} field must be a number.`); failed = true; }
            break;
          case 'integer':
            if (!Number.isInteger(Number(value)) || typeof value === 'boolean' || value === '') { add(field, `The ${name} field must be an integer.`); failed = true; }
            break;
          case 'boolean':
            if (!isBool(value)) { add(field, `The ${name} field must be true or false.`); failed = true; }
            break;
          case 'array':
            if (typeof value !== 'object' || value === null) { add(field, `The ${name} field must be an array.`); failed = true; }
            break;
          case 'min': {
            const n = Number(arg);
            if (isNumeric && Number(value) < n) add(field, `The ${name} field must be at least ${n}.`);
            else if (isArray && Array.isArray(value) && value.length < n) add(field, `The ${name} field must have at least ${n} items.`);
            else if (!isNumeric && !isArray && String(value).length < n) add(field, `The ${name} field must be at least ${n} characters.`);
            break;
          }
          case 'max': {
            const n = Number(arg);
            if (isNumeric && Number(value) > n) add(field, `The ${name} field must not be greater than ${n}.`);
            else if (isArray && Array.isArray(value) && value.length > n) add(field, `The ${name} field must not have more than ${n} items.`);
            else if (!isNumeric && !isArray && String(value).length > n) add(field, `The ${name} field must not be greater than ${n} characters.`);
            break;
          }
          case 'in':
            if (!arg.split(',').includes(String(value))) { add(field, `The selected ${name} is invalid.`); failed = true; }
            break;
          case 'confirmed':
            if (data[`${field}_confirmation`] !== value) add(field, `The ${name} field confirmation does not match.`);
            break;
          default:
            break;
        }
      }
      if (!errors[field]) {
        let v = value;
        if (list.includes('boolean')) v = toBool(value);
        else if (list.includes('integer')) v = parseInt(value, 10);
        else if (list.includes('numeric')) v = Number(value);
        set(out, field, v);
      }
    }
  }

  if (Object.keys(errors).length) validationError(errors);
  return out;
}
