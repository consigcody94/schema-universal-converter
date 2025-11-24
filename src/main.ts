import { Actor } from 'apify';
import { log } from 'crawlee';
import { compile as compileJsonSchema } from 'json-schema-to-typescript';
import { zodToJsonSchema } from 'zod-to-json-schema';
import Ajv from 'ajv';
import yaml from 'js-yaml';
import axios from 'axios';
import { z } from 'zod';

type SchemaFormat = 'json-schema' | 'typescript' | 'zod' | 'openapi' | 'graphql' | 'protobuf' | 'avro';

interface Input {
    sourceFormat: SchemaFormat;
    targetFormats: SchemaFormat[];
    schemaSource: 'direct' | 'url' | 'file';
    schemaInput: string;
    conversionOptions: {
        typescript?: {
            bannerComment?: string;
            style?: {
                semi?: boolean;
                singleQuote?: boolean;
            };
            strictIndexSignatures?: boolean;
        };
        zod?: {
            strict?: boolean;
            errorMessages?: boolean;
        };
        openapi?: {
            version?: string;
            includeExamples?: boolean;
        };
        graphql?: {
            includeDescriptions?: boolean;
            nullableArrayItems?: boolean;
        };
    };
    validateSchema: boolean;
    generateExamples: boolean;
}

interface ConversionResult {
    sourceFormat: SchemaFormat;
    targetFormat: SchemaFormat;
    output: string;
    valid: boolean;
    errors?: string[];
    metadata?: {
        typeCount?: number;
        complexity?: string;
        size?: number;
    };
}

async function loadSchema(input: Input): Promise<any> {
    let schemaContent: string;

    if (input.schemaSource === 'url') {
        log.info('Fetching schema from URL', { url: input.schemaInput });
        const response = await axios.get(input.schemaInput);
        schemaContent = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
    } else if (input.schemaSource === 'file') {
        throw new Error('File source not supported in Actor environment. Use direct input or URL.');
    } else {
        schemaContent = input.schemaInput;
    }

    // Parse schema based on format
    if (input.sourceFormat === 'json-schema' || input.sourceFormat === 'openapi') {
        try {
            return JSON.parse(schemaContent);
        } catch {
            // Try YAML
            return yaml.load(schemaContent);
        }
    }

    return schemaContent;
}

function validateJsonSchema(schema: any): { valid: boolean; errors?: string[] } {
    try {
        const ajv = new Ajv({ strict: false });
        const metaSchema = require('ajv/dist/refs/json-schema-draft-07.json');
        ajv.addMetaSchema(metaSchema);

        const valid = ajv.validateSchema(schema);
        if (!valid && ajv.errors) {
            return {
                valid: false,
                errors: ajv.errors.map(e => `${e.instancePath} ${e.message}`),
            };
        }

        return { valid: true };
    } catch (error: any) {
        return { valid: false, errors: [error.message] };
    }
}

async function convertJsonSchemaToTypeScript(
    schema: any,
    options: Input['conversionOptions']
): Promise<string> {
    const tsOptions: any = {
        bannerComment: options.typescript?.bannerComment || '',
        style: options.typescript?.style || {},
        strictIndexSignatures: options.typescript?.strictIndexSignatures ?? false,
    };

    const typescript = await compileJsonSchema(schema, 'RootSchema', tsOptions);
    return typescript;
}

function convertJsonSchemaToZod(schema: any, options: Input['conversionOptions']): string {
    const strict = options.zod?.strict ?? true;
    const errorMessages = options.zod?.errorMessages ?? true;

    let zodCode = 'import { z } from "zod";\n\n';

    function jsonSchemaToZod(schema: any, name: string = 'schema'): string {
        if (schema.type === 'object') {
            const properties = schema.properties || {};
            const required = schema.required || [];

            const fields = Object.entries(properties)
                .map(([key, prop]: [string, any]) => {
                    const fieldSchema = jsonSchemaToZod(prop, key);
                    const isRequired = required.includes(key);
                    return `  ${key}: ${fieldSchema}${isRequired ? '' : '.optional()'}`;
                })
                .join(',\n');

            return `z.object({\n${fields}\n})${strict ? '.strict()' : ''}`;
        } else if (schema.type === 'array') {
            const items = schema.items || { type: 'any' };
            return `z.array(${jsonSchemaToZod(items, 'item')})`;
        } else if (schema.type === 'string') {
            let zodType = 'z.string()';

            if (schema.format === 'email') zodType += '.email()';
            else if (schema.format === 'url') zodType += '.url()';
            else if (schema.format === 'uuid') zodType += '.uuid()';
            else if (schema.format === 'date-time') zodType = 'z.coerce.date()';

            if (schema.minLength) zodType += `.min(${schema.minLength})`;
            if (schema.maxLength) zodType += `.max(${schema.maxLength})`;
            if (schema.pattern) zodType += `.regex(/${schema.pattern}/)`;

            if (errorMessages && schema.description) {
                zodType += `.describe("${schema.description}")`;
            }

            return zodType;
        } else if (schema.type === 'number' || schema.type === 'integer') {
            let zodType = schema.type === 'integer' ? 'z.number().int()' : 'z.number()';

            if (schema.minimum !== undefined) zodType += `.min(${schema.minimum})`;
            if (schema.maximum !== undefined) zodType += `.max(${schema.maximum})`;

            return zodType;
        } else if (schema.type === 'boolean') {
            return 'z.boolean()';
        } else if (schema.type === 'null') {
            return 'z.null()';
        } else if (schema.enum) {
            const values = schema.enum.map((v: any) =>
                typeof v === 'string' ? `"${v}"` : v
            );
            return `z.enum([${values.join(', ')}])`;
        } else if (schema.oneOf) {
            const options = schema.oneOf.map((s: any, i: number) =>
                jsonSchemaToZod(s, `option${i}`)
            );
            return `z.union([${options.join(', ')}])`;
        }

        return 'z.any()';
    }

    const zodSchema = jsonSchemaToZod(schema, 'RootSchema');
    zodCode += `export const schema = ${zodSchema};\n\n`;
    zodCode += `export type Schema = z.infer<typeof schema>;\n`;

    return zodCode;
}

function convertJsonSchemaToOpenAPI(schema: any, options: Input['conversionOptions']): string {
    const version = options.openapi?.version || '3.0.0';
    const includeExamples = options.openapi?.includeExamples ?? true;

    const openApiDoc: any = {
        openapi: version,
        info: {
            title: 'Generated API',
            version: '1.0.0',
            description: 'Auto-generated from JSON Schema',
        },
        paths: {},
        components: {
            schemas: {
                RootSchema: schema,
            },
        },
    };

    // Add example if requested
    if (includeExamples && schema.type === 'object') {
        const example: any = {};
        for (const [key, prop] of Object.entries(schema.properties || {})) {
            const p = prop as any;
            if (p.type === 'string') example[key] = 'example string';
            else if (p.type === 'number') example[key] = 42;
            else if (p.type === 'boolean') example[key] = true;
            else if (p.type === 'array') example[key] = [];
            else if (p.type === 'object') example[key] = {};
        }
        openApiDoc.components.schemas.RootSchema.example = example;
    }

    return JSON.stringify(openApiDoc, null, 2);
}

function convertJsonSchemaToGraphQL(schema: any, options: Input['conversionOptions']): string {
    const includeDescriptions = options.graphql?.includeDescriptions ?? true;

    function jsonSchemaToGraphQL(schema: any, typeName: string = 'RootType'): string {
        if (schema.type === 'object') {
            const properties = schema.properties || {};
            const required = schema.required || [];

            let graphqlType = includeDescriptions && schema.description
                ? `"""${schema.description}"""\n`
                : '';

            graphqlType += `type ${typeName} {\n`;

            for (const [key, prop] of Object.entries(properties)) {
                const p = prop as any;
                const isRequired = required.includes(key);
                const fieldType = getGraphQLType(p);

                if (includeDescriptions && p.description) {
                    graphqlType += `  """${p.description}"""\n`;
                }

                graphqlType += `  ${key}: ${fieldType}${isRequired ? '!' : ''}\n`;
            }

            graphqlType += '}\n';
            return graphqlType;
        }

        return '';
    }

    function getGraphQLType(schema: any): string {
        if (schema.type === 'string') {
            if (schema.format === 'date-time') return 'DateTime';
            return 'String';
        } else if (schema.type === 'number') {
            return 'Float';
        } else if (schema.type === 'integer') {
            return 'Int';
        } else if (schema.type === 'boolean') {
            return 'Boolean';
        } else if (schema.type === 'array') {
            const itemType = getGraphQLType(schema.items || { type: 'string' });
            return `[${itemType}]`;
        } else if (schema.type === 'object') {
            return 'JSON';
        }

        return 'String';
    }

    let graphqlSchema = '# Auto-generated GraphQL schema\n\n';
    graphqlSchema += 'scalar DateTime\n';
    graphqlSchema += 'scalar JSON\n\n';
    graphqlSchema += jsonSchemaToGraphQL(schema, 'RootType');

    return graphqlSchema;
}

function generateExampleData(schema: any): any {
    if (schema.type === 'object') {
        const example: any = {};
        for (const [key, prop] of Object.entries(schema.properties || {})) {
            example[key] = generateExampleData(prop as any);
        }
        return example;
    } else if (schema.type === 'array') {
        return [generateExampleData(schema.items || { type: 'string' })];
    } else if (schema.type === 'string') {
        if (schema.format === 'email') return 'user@example.com';
        if (schema.format === 'url') return 'https://example.com';
        if (schema.format === 'uuid') return '550e8400-e29b-41d4-a716-446655440000';
        if (schema.format === 'date-time') return new Date().toISOString();
        if (schema.enum) return schema.enum[0];
        return 'example string';
    } else if (schema.type === 'number' || schema.type === 'integer') {
        return 42;
    } else if (schema.type === 'boolean') {
        return true;
    }

    return null;
}

async function convertSchema(input: Input): Promise<ConversionResult[]> {
    const results: ConversionResult[] = [];

    // Load source schema
    const sourceSchema = await loadSchema(input);

    // Validate if requested
    if (input.validateSchema && input.sourceFormat === 'json-schema') {
        const validation = validateJsonSchema(sourceSchema);
        if (!validation.valid) {
            log.warning('Source schema validation failed', { errors: validation.errors });
        }
    }

    // Convert source to JSON Schema first (as intermediate format)
    let jsonSchema: any;

    if (input.sourceFormat === 'json-schema') {
        jsonSchema = sourceSchema;
    } else if (input.sourceFormat === 'openapi') {
        // Extract schema from OpenAPI
        jsonSchema = sourceSchema.components?.schemas?.RootSchema || sourceSchema;
    } else {
        // For TypeScript, Zod, GraphQL, Protobuf, Avro - these would need dedicated parsers
        throw new Error(
            `Conversion from ${input.sourceFormat} not yet fully implemented. Use JSON Schema as source.`
        );
    }

    // Convert to each target format
    for (const targetFormat of input.targetFormats) {
        try {
            log.info(`Converting to ${targetFormat}`);

            let output: string;

            if (targetFormat === 'json-schema') {
                output = JSON.stringify(jsonSchema, null, 2);
            } else if (targetFormat === 'typescript') {
                output = await convertJsonSchemaToTypeScript(jsonSchema, input.conversionOptions);
            } else if (targetFormat === 'zod') {
                output = convertJsonSchemaToZod(jsonSchema, input.conversionOptions);
            } else if (targetFormat === 'openapi') {
                output = convertJsonSchemaToOpenAPI(jsonSchema, input.conversionOptions);
            } else if (targetFormat === 'graphql') {
                output = convertJsonSchemaToGraphQL(jsonSchema, input.conversionOptions);
            } else {
                throw new Error(`Conversion to ${targetFormat} not yet implemented`);
            }

            results.push({
                sourceFormat: input.sourceFormat,
                targetFormat,
                output,
                valid: true,
                metadata: {
                    size: output.length,
                    typeCount: (output.match(/type |interface |z\./g) || []).length,
                    complexity: output.length < 500 ? 'simple' : output.length < 2000 ? 'medium' : 'complex',
                },
            });

            log.info(`✅ Converted to ${targetFormat}`, {
                size: output.length,
            });
        } catch (error: any) {
            log.error(`Failed to convert to ${targetFormat}`, { error: error.message });

            results.push({
                sourceFormat: input.sourceFormat,
                targetFormat,
                output: '',
                valid: false,
                errors: [error.message],
            });
        }
    }

    // Generate examples if requested
    if (input.generateExamples && jsonSchema) {
        try {
            const exampleData = generateExampleData(jsonSchema);

            results.push({
                sourceFormat: input.sourceFormat,
                targetFormat: 'json-schema' as SchemaFormat,
                output: JSON.stringify(exampleData, null, 2),
                valid: true,
                metadata: {
                    size: JSON.stringify(exampleData).length,
                },
            });

            log.info('✅ Generated example data');
        } catch (error: any) {
            log.error('Failed to generate example data', { error: error.message });
        }
    }

    return results;
}

async function main() {
    await Actor.init();

    try {
        const input = await Actor.getInput<Input>();

        if (!input?.sourceFormat || !input?.targetFormats) {
            throw new Error('Missing required input: sourceFormat and targetFormats');
        }

        log.info('Starting Schema Universal Converter', {
            sourceFormat: input.sourceFormat,
            targetFormats: input.targetFormats,
        });

        const results = await convertSchema(input);

        // Store each conversion result
        for (const result of results) {
            await Actor.pushData(result);

            // Also store as individual key-value for easy access
            if (result.valid) {
                const key = `${result.targetFormat}_output`;
                await Actor.setValue(key, result.output);
            }
        }

        // Store summary
        await Actor.setValue('conversion_summary', {
            sourceFormat: input.sourceFormat,
            targetFormats: input.targetFormats,
            successfulConversions: results.filter(r => r.valid).length,
            failedConversions: results.filter(r => !r.valid).length,
            timestamp: new Date().toISOString(),
        });

        const successCount = results.filter(r => r.valid).length;
        log.info('✅ Schema Universal Converter complete', {
            successful: successCount,
            failed: results.length - successCount,
        });
    } catch (error) {
        log.error('Actor failed with error', { error });
        throw error;
    }

    await Actor.exit();
}

main();
