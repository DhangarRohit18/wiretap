import crypto from 'node:crypto';
import type {
  JsonSchemaType,
  NormalizedSchema,
  SchemaChange,
  SchemaChangeRuleCode,
  SchemaDiffResult,
  SchemaDirection,
  SchemaInputMode,
  SchemaSeverity,
} from './types.ts';

const VALID_JSON_TYPES = new Set<JsonSchemaType>([
  'string',
  'number',
  'integer',
  'boolean',
  'null',
  'array',
  'object',
]);

const SCHEMA_META_KEYS = new Set([
  '$schema',
  '$id',
  'title',
  'description',
  'type',
  'properties',
  'required',
  'items',
  'enum',
  'format',
  'nullable',
  'oneOf',
  'anyOf',
  'allOf',
  'additionalProperties',
  'default',
  'example',
  'examples',
  '$defs',
  'definitions',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
]);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function detectStringFormat(value: string): string | undefined {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    return 'uuid';
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return 'date-time';
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return 'date';
  }
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    return 'email';
  }
  if (/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(value)) {
    return 'uri';
  }
  return undefined;
}

function normalizeTypeArray(types: JsonSchemaType[]): {
  types: JsonSchemaType[];
  nullable: boolean;
} {
  let nullable = false;
  const set = new Set<JsonSchemaType>();

  for (const t of types) {
    if (t === 'null') {
      nullable = true;
    } else {
      set.add(t);
    }
  }

  // In a union containing both integer and number, number covers integer
  if (set.has('number') && set.has('integer')) {
    set.delete('integer');
  }

  const out = [...set].sort();
  if (out.length === 0 && nullable) {
    return { types: ['null'], nullable: true };
  }
  return { types: out, nullable };
}

/**
 * Merges multiple normalized schemas (e.g., array item samples or anyOf/oneOf branches)
 * into a single canonical NormalizedSchema.
 */
export function mergeNormalizedSchemas(schemas: NormalizedSchema[]): NormalizedSchema {
  if (schemas.length === 0) {
    return { types: [], nullable: false };
  }
  if (schemas.length === 1) {
    return schemas[0];
  }

  const collectedTypes: JsonSchemaType[] = [];
  let nullable = false;
  const formats = new Set<string>();
  let allStringsHaveSameFormat = true;
  let sawString = false;

  const objectSchemas: NormalizedSchema[] = [];
  const arrayItemSchemas: NormalizedSchema[] = [];
  const enumSet = new Map<string, unknown>();
  let allHaveEnums = true;

  for (const schema of schemas) {
    if (schema.nullable) nullable = true;
    for (const t of schema.types) {
      if (t === 'null') {
        nullable = true;
      } else {
        collectedTypes.push(t);
      }
    }

    if (schema.types.includes('string')) {
      sawString = true;
      if (schema.format) {
        formats.add(schema.format);
      } else {
        allStringsHaveSameFormat = false;
      }
    }

    if (schema.types.includes('object') && schema.properties) {
      objectSchemas.push(schema);
    }

    if (schema.types.includes('array') && schema.items) {
      arrayItemSchemas.push(schema.items);
    }

    if (schema.enumValues && schema.enumValues.length > 0) {
      for (const v of schema.enumValues) {
        enumSet.set(JSON.stringify(v), v);
      }
    } else if (!(schema.types.length === 1 && schema.types[0] === 'null')) {
      allHaveEnums = false;
    }
  }

  const norm = normalizeTypeArray(collectedTypes);
  const merged: NormalizedSchema = {
    types: norm.types,
    nullable: nullable || norm.nullable,
  };

  if (sawString && allStringsHaveSameFormat && formats.size === 1) {
    merged.format = [...formats][0];
  }

  if (allHaveEnums && enumSet.size > 0) {
    merged.enumValues = [...enumSet.values()];
  }

  if (objectSchemas.length > 0) {
    const propBuckets: Record<string, NormalizedSchema[]> = {};
    const requiredCounts = new Map<string, number>();

    for (const objSchema of objectSchemas) {
      const props = objSchema.properties ?? {};
      const reqSet = new Set(objSchema.required ?? []);
      for (const [key, propSchema] of Object.entries(props)) {
        if (!propBuckets[key]) propBuckets[key] = [];
        propBuckets[key].push(propSchema);
        if (reqSet.has(key)) {
          requiredCounts.set(key, (requiredCounts.get(key) ?? 0) + 1);
        }
      }
    }

    const mergedProps: Record<string, NormalizedSchema> = {};
    const mergedRequired: string[] = [];
    for (const key of Object.keys(propBuckets).sort()) {
      mergedProps[key] = mergeNormalizedSchemas(propBuckets[key]);
      if (requiredCounts.get(key) === objectSchemas.length) {
        mergedRequired.push(key);
      }
    }
    merged.properties = mergedProps;
    merged.required = mergedRequired;
  }

  if (arrayItemSchemas.length > 0) {
    merged.items = mergeNormalizedSchemas(arrayItemSchemas);
  }

  return merged;
}

/**
 * Recursively infers a NormalizedSchema from any raw JSON sample payload.
 */
export function inferJsonSchema(value: unknown): NormalizedSchema {
  if (value === null) {
    return { types: ['null'], nullable: true };
  }
  if (typeof value === 'boolean') {
    return { types: ['boolean'], nullable: false };
  }
  if (typeof value === 'number') {
    return {
      types: [Number.isInteger(value) ? 'integer' : 'number'],
      nullable: false,
    };
  }
  if (typeof value === 'string') {
    const format = detectStringFormat(value);
    return {
      types: ['string'],
      nullable: false,
      ...(format ? { format } : {}),
    };
  }
  if (Array.isArray(value)) {
    const items =
      value.length > 0
        ? mergeNormalizedSchemas(value.map((el) => inferJsonSchema(el)))
        : { types: [], nullable: false };
    return {
      types: ['array'],
      nullable: false,
      items,
    };
  }
  if (isPlainObject(value)) {
    const properties: Record<string, NormalizedSchema> = {};
    const required: string[] = [];
    for (const key of Object.keys(value).sort()) {
      properties[key] = inferJsonSchema(value[key]);
      required.push(key);
    }
    return {
      types: ['object'],
      nullable: false,
      properties,
      required,
    };
  }
  return { types: [], nullable: false };
}

/**
 * Detects whether a parsed JSON value looks like an explicit JSON Schema / OpenAPI Schema
 * rather than a raw sample JSON payload.
 */
export function isExplicitJsonSchema(value: unknown): boolean {
  if (!isPlainObject(value)) return false;

  if (typeof value.$schema === 'string') return true;
  if (Array.isArray(value.oneOf) || Array.isArray(value.anyOf) || Array.isArray(value.allOf)) {
    return true;
  }
  if (isPlainObject(value.properties)) return true;
  if (isPlainObject(value.items)) return true;
  if (Array.isArray(value.required) && value.required.every((r) => typeof r === 'string')) {
    return true;
  }

  const keys = Object.keys(value);
  if (keys.length === 0) return false;

  const hasValidType =
    (typeof value.type === 'string' && VALID_JSON_TYPES.has(value.type as JsonSchemaType)) ||
    (Array.isArray(value.type) &&
      value.type.length > 0 &&
      value.type.every((t) => typeof t === 'string' && VALID_JSON_TYPES.has(t as JsonSchemaType)));

  if (hasValidType && keys.every((k) => SCHEMA_META_KEYS.has(k))) {
    return true;
  }

  return false;
}

/**
 * Normalizes an explicit JSON Schema / OpenAPI Schema object into our canonical NormalizedSchema.
 */
export function normalizeExplicitSchema(raw: unknown): NormalizedSchema {
  if (!isPlainObject(raw)) {
    return { types: [], nullable: false };
  }

  if (Array.isArray(raw.anyOf) && raw.anyOf.length > 0) {
    const merged = mergeNormalizedSchemas(raw.anyOf.map((b) => normalizeExplicitSchema(b)));
    if (raw.nullable === true) merged.nullable = true;
    return merged;
  }

  if (Array.isArray(raw.oneOf) && raw.oneOf.length > 0) {
    const merged = mergeNormalizedSchemas(raw.oneOf.map((b) => normalizeExplicitSchema(b)));
    if (raw.nullable === true) merged.nullable = true;
    return merged;
  }

  if (Array.isArray(raw.allOf) && raw.allOf.length > 0) {
    const parts = raw.allOf.map((b) => normalizeExplicitSchema(b));
    const props: Record<string, NormalizedSchema> = {};
    const req = new Set<string>();
    const types: JsonSchemaType[] = [];
    let nullable = raw.nullable === true;
    for (const part of parts) {
      if (part.nullable) nullable = true;
      types.push(...part.types);
      for (const [k, v] of Object.entries(part.properties ?? {})) {
        props[k] = v;
      }
      for (const r of part.required ?? []) {
        req.add(r);
      }
    }
    const norm = normalizeTypeArray(types);
    return {
      types: norm.types.length > 0 ? norm.types : Object.keys(props).length > 0 ? ['object'] : [],
      nullable: nullable || norm.nullable,
      ...(Object.keys(props).length > 0 ? { properties: props, required: [...req].sort() } : {}),
    };
  }

  const rawTypes: JsonSchemaType[] = [];
  if (typeof raw.type === 'string' && VALID_JSON_TYPES.has(raw.type as JsonSchemaType)) {
    rawTypes.push(raw.type as JsonSchemaType);
  } else if (Array.isArray(raw.type)) {
    for (const t of raw.type) {
      if (typeof t === 'string' && VALID_JSON_TYPES.has(t as JsonSchemaType)) {
        rawTypes.push(t as JsonSchemaType);
      }
    }
  } else if (isPlainObject(raw.properties)) {
    rawTypes.push('object');
  } else if (isPlainObject(raw.items)) {
    rawTypes.push('array');
  }

  const norm = normalizeTypeArray(rawTypes);
  const nullable = raw.nullable === true || norm.nullable;

  const result: NormalizedSchema = {
    types: norm.types,
    nullable,
  };

  if (typeof raw.format === 'string' && raw.format.trim() !== '') {
    result.format = raw.format.trim();
  }

  if (Array.isArray(raw.enum)) {
    const seen = new Set<string>();
    const enumVals: unknown[] = [];
    for (const item of raw.enum) {
      if (item === null) {
        result.nullable = true;
        continue;
      }
      const key = JSON.stringify(item);
      if (!seen.has(key)) {
        seen.add(key);
        enumVals.push(item);
      }
    }
    if (enumVals.length > 0) {
      result.enumValues = enumVals;
    }
    if (result.types.length === 0 && enumVals.length > 0) {
      const inferredFromEnum = mergeNormalizedSchemas(enumVals.map((v) => inferJsonSchema(v)));
      result.types = inferredFromEnum.types;
    }
  }

  if (isPlainObject(raw.properties)) {
    const props: Record<string, NormalizedSchema> = {};
    for (const key of Object.keys(raw.properties).sort()) {
      props[key] = normalizeExplicitSchema(raw.properties[key]);
    }
    result.properties = props;
    result.required = Array.isArray(raw.required)
      ? raw.required.filter((r): r is string => typeof r === 'string').sort()
      : [];
  }

  if (isPlainObject(raw.items)) {
    result.items = normalizeExplicitSchema(raw.items);
  }

  if (typeof raw.additionalProperties === 'boolean') {
    result.additionalProperties = raw.additionalProperties;
  } else if (isPlainObject(raw.additionalProperties)) {
    result.additionalProperties = normalizeExplicitSchema(raw.additionalProperties);
  }

  return result;
}

export function normalizeSchemaInput(
  input: unknown,
  mode: SchemaInputMode
): { schema: NormalizedSchema; resolvedMode: 'payload' | 'schema' } {
  const parsed = typeof input === 'string' ? JSON.parse(input) : input;

  if (mode === 'schema') {
    return { schema: normalizeExplicitSchema(parsed), resolvedMode: 'schema' };
  }
  if (mode === 'payload') {
    return { schema: inferJsonSchema(parsed), resolvedMode: 'payload' };
  }

  if (isExplicitJsonSchema(parsed)) {
    return { schema: normalizeExplicitSchema(parsed), resolvedMode: 'schema' };
  }
  return { schema: inferJsonSchema(parsed), resolvedMode: 'payload' };
}

function formatSchemaSummary(schema: NormalizedSchema): string {
  const typeLabel =
    schema.types.length > 0 ? schema.types.join(' | ') : 'unknown';
  const nullSuffix =
    schema.nullable && !(schema.types.length === 1 && schema.types[0] === 'null')
      ? ' | null'
      : '';
  const formatSuffix = schema.format ? `<${schema.format}>` : '';
  const enumSuffix = schema.enumValues
    ? ` enum[${schema.enumValues.map((v) => JSON.stringify(v)).join(', ')}]`
    : '';
  return `${typeLabel}${formatSuffix}${nullSuffix}${enumSuffix}`;
}

function formatChildPath(parentPath: string, key: string): string {
  if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key)) {
    return `${parentPath}.${key}`;
  }
  return `${parentPath}[${JSON.stringify(key)}]`;
}

function pushChange(
  changes: SchemaChange[],
  path: string,
  severity: SchemaSeverity,
  ruleCode: SchemaChangeRuleCode,
  message: string,
  before: string,
  after: string
): void {
  changes.push({
    id: crypto.randomUUID(),
    path,
    severity,
    ruleCode,
    message,
    before,
    after,
  });
}

function isBaseTypeSatisfiedByCandidate(
  baseType: JsonSchemaType,
  candTypes: JsonSchemaType[]
): { satisfied: boolean; widenedViaIntToNum: boolean } {
  if (candTypes.includes(baseType)) {
    return { satisfied: true, widenedViaIntToNum: false };
  }
  if (baseType === 'integer' && candTypes.includes('number')) {
    return { satisfied: true, widenedViaIntToNum: true };
  }
  return { satisfied: false, widenedViaIntToNum: false };
}

function diffSchemasRecursive(
  baseline: NormalizedSchema,
  candidate: NormalizedSchema,
  path: string,
  direction: SchemaDirection,
  changes: SchemaChange[]
): void {
  // 1. Nullability drift
  const baseOnlyNull = baseline.types.length === 1 && baseline.types[0] === 'null';
  const candOnlyNull = candidate.types.length === 1 && candidate.types[0] === 'null';

  if (!baseOnlyNull && !candOnlyNull) {
    if (!baseline.nullable && candidate.nullable) {
      pushChange(
        changes,
        path,
        'BREAKING',
        'BECAME_NULLABLE',
        'Field became nullable; strict consumers not guarding against null may fail.',
        formatSchemaSummary(baseline),
        formatSchemaSummary(candidate)
      );
    } else if (baseline.nullable && !candidate.nullable) {
      pushChange(
        changes,
        path,
        direction === 'request' ? 'BREAKING' : 'NON_BREAKING',
        'BECAME_NON_NULLABLE',
        direction === 'request'
          ? 'Request field no longer accepts null; clients sending null will fail validation.'
          : 'Response field is no longer nullable; producer now guarantees a non-null value.',
        formatSchemaSummary(baseline),
        formatSchemaSummary(candidate)
      );
    }
  }

  // 2. Type compatibility & widening
  if (baseline.types.length > 0 && candidate.types.length > 0) {
    const baseTypes = baseline.types;
    const candTypes = candidate.types;

    let allSatisfied = true;
    let widenedIntToNum = false;
    for (const bt of baseTypes) {
      const res = isBaseTypeSatisfiedByCandidate(bt, candTypes);
      if (!res.satisfied) {
        allSatisfied = false;
        break;
      }
      if (res.widenedViaIntToNum) widenedIntToNum = true;
    }

    if (!allSatisfied) {
      pushChange(
        changes,
        path,
        'BREAKING',
        'TYPE_CHANGED_INCOMPATIBLE',
        `Incompatible type change from ${baseTypes.join(' | ')} to ${candTypes.join(' | ')}.`,
        formatSchemaSummary(baseline),
        formatSchemaSummary(candidate)
      );
      return;
    }

    const extraCandTypes = candTypes.filter(
      (ct) => !baseTypes.includes(ct) && !(ct === 'number' && baseTypes.includes('integer'))
    );

    if (widenedIntToNum || extraCandTypes.length > 0) {
      pushChange(
        changes,
        path,
        'WARNING',
        'TYPE_WIDENED',
        `Type widened from ${baseTypes.join(' | ')} to ${candTypes.join(' | ')}; verify downstream type parsers.`,
        formatSchemaSummary(baseline),
        formatSchemaSummary(candidate)
      );
    }
  }

  // 3. String format changes
  if (baseline.types.includes('string') && candidate.types.includes('string')) {
    const baseFmt = baseline.format ?? null;
    const candFmt = candidate.format ?? null;
    if (baseFmt !== candFmt) {
      pushChange(
        changes,
        path,
        'WARNING',
        'FORMAT_CHANGED',
        `String format changed from ${baseFmt ?? 'unformatted'} to ${candFmt ?? 'unformatted'}.`,
        baseFmt ?? 'string (none)',
        candFmt ?? 'string (none)'
      );
    }
  }

  // 4. Enum narrowing / widening
  if (baseline.enumValues || candidate.enumValues) {
    const baseEnums = baseline.enumValues ?? [];
    const candEnums = candidate.enumValues ?? [];

    if (baseline.enumValues && candidate.enumValues) {
      const candKeySet = new Set(candEnums.map((v) => JSON.stringify(v)));
      const baseKeySet = new Set(baseEnums.map((v) => JSON.stringify(v)));

      const removedValues = baseEnums.filter((v) => !candKeySet.has(JSON.stringify(v)));
      const addedValues = candEnums.filter((v) => !baseKeySet.has(JSON.stringify(v)));

      if (removedValues.length > 0) {
        pushChange(
          changes,
          path,
          'BREAKING',
          'ENUM_NARROWED',
          `Enum narrowed: removed ${removedValues.map((v) => JSON.stringify(v)).join(', ')}.`,
          `[${baseEnums.map((v) => JSON.stringify(v)).join(', ')}]`,
          `[${candEnums.map((v) => JSON.stringify(v)).join(', ')}]`
        );
      }
      if (addedValues.length > 0) {
        pushChange(
          changes,
          path,
          'NON_BREAKING',
          'ENUM_WIDENED',
          `Enum widened: added ${addedValues.map((v) => JSON.stringify(v)).join(', ')}.`,
          `[${baseEnums.map((v) => JSON.stringify(v)).join(', ')}]`,
          `[${candEnums.map((v) => JSON.stringify(v)).join(', ')}]`
        );
      }
    } else if (!baseline.enumValues && candidate.enumValues) {
      pushChange(
        changes,
        path,
        'BREAKING',
        'ENUM_NARROWED',
        'Previously unrestricted value set is now constrained to an enum.',
        formatSchemaSummary(baseline),
        `enum[${candEnums.map((v) => JSON.stringify(v)).join(', ')}]`
      );
    } else if (baseline.enumValues && !candidate.enumValues) {
      pushChange(
        changes,
        path,
        'NON_BREAKING',
        'ENUM_WIDENED',
        'Enum restriction removed; field now accepts any value of its base type.',
        `enum[${baseEnums.map((v) => JSON.stringify(v)).join(', ')}]`,
        formatSchemaSummary(candidate)
      );
    }
  }

  // 5. Object properties & requiredness
  if (baseline.types.includes('object') && candidate.types.includes('object')) {
    const baseProps = baseline.properties ?? {};
    const candProps = candidate.properties ?? {};
    const baseReq = new Set(baseline.required ?? []);
    const candReq = new Set(candidate.required ?? []);

    for (const key of Object.keys(baseProps).sort()) {
      const childPath = formatChildPath(path, key);
      if (!(key in candProps)) {
        pushChange(
          changes,
          childPath,
          'BREAKING',
          'PROPERTY_REMOVED',
          `Property '${key}' was removed from candidate schema.`,
          formatSchemaSummary(baseProps[key]),
          'removed'
        );
        continue;
      }

      const wasRequired = baseReq.has(key);
      const isRequired = candReq.has(key);

      if (wasRequired && !isRequired) {
        pushChange(
          changes,
          childPath,
          direction === 'response' ? 'BREAKING' : 'NON_BREAKING',
          'REQUIRED_TO_OPTIONAL',
          direction === 'response'
            ? `Required response property '${key}' became optional; consumers relying on its presence may fail.`
            : `Request property '${key}' became optional; existing clients remain compatible.`,
          'required',
          'optional'
        );
      } else if (!wasRequired && isRequired) {
        pushChange(
          changes,
          childPath,
          direction === 'request' ? 'BREAKING' : 'NON_BREAKING',
          'OPTIONAL_TO_REQUIRED',
          direction === 'request'
            ? `Optional request property '${key}' became required; existing clients omitting it will fail.`
            : `Optional response property '${key}' became required; producer now guarantees it.`,
          'optional',
          'required'
        );
      }

      diffSchemasRecursive(baseProps[key], candProps[key], childPath, direction, changes);
    }

    for (const key of Object.keys(candProps).sort()) {
      if (key in baseProps) continue;
      const childPath = formatChildPath(path, key);
      const isRequired = candReq.has(key);

      if (isRequired) {
        pushChange(
          changes,
          childPath,
          direction === 'request' ? 'BREAKING' : 'NON_BREAKING',
          'REQUIRED_PROPERTY_ADDED',
          direction === 'request'
            ? `New required request property '${key}' added; existing callers omitting it will break.`
            : `New required response property '${key}' added.`,
          'absent',
          `required ${formatSchemaSummary(candProps[key])}`
        );
      } else {
        pushChange(
          changes,
          childPath,
          'NON_BREAKING',
          'OPTIONAL_PROPERTY_ADDED',
          `Optional property '${key}' added.`,
          'absent',
          `optional ${formatSchemaSummary(candProps[key])}`
        );
      }
    }
  }

  // 6. Array items
  if (
    baseline.types.includes('array') &&
    candidate.types.includes('array') &&
    baseline.items &&
    candidate.items
  ) {
    if (baseline.items.types.length > 0 && candidate.items.types.length > 0) {
      diffSchemasRecursive(baseline.items, candidate.items, `${path}[*]`, direction, changes);
    }
  }
}

/**
 * Compares baseline and candidate JSON payloads or explicit JSON Schemas,
 * returning exact JSONPath-annotated changes and an overall compatibility verdict.
 */
export function analyzeSchemaDiff(params: {
  baseline: unknown;
  candidate: unknown;
  mode?: SchemaInputMode;
  direction?: SchemaDirection;
}): SchemaDiffResult {
  const mode = params.mode ?? 'auto';
  const direction = params.direction ?? 'response';

  const baseNorm = normalizeSchemaInput(params.baseline, mode);
  const candNorm = normalizeSchemaInput(params.candidate, mode);

  const changes: SchemaChange[] = [];
  diffSchemasRecursive(baseNorm.schema, candNorm.schema, '$', direction, changes);

  const severityOrder: Record<SchemaSeverity, number> = {
    BREAKING: 0,
    WARNING: 1,
    NON_BREAKING: 2,
  };
  changes.sort((a, b) => {
    const sDiff = severityOrder[a.severity] - severityOrder[b.severity];
    if (sDiff !== 0) return sDiff;
    return a.path.localeCompare(b.path);
  });

  const breaking = changes.filter((c) => c.severity === 'BREAKING').length;
  const warning = changes.filter((c) => c.severity === 'WARNING').length;
  const nonBreaking = changes.filter((c) => c.severity === 'NON_BREAKING').length;

  return {
    verdict: breaking > 0 ? 'BREAKING_CHANGES_DETECTED' : 'COMPATIBLE',
    direction,
    resolvedMode: {
      baseline: baseNorm.resolvedMode,
      candidate: candNorm.resolvedMode,
    },
    summary: {
      total: changes.length,
      breaking,
      warning,
      nonBreaking,
    },
    changes,
    baselineSchema: baseNorm.schema,
    candidateSchema: candNorm.schema,
  };
}
