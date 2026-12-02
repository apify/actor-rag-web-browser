import { log } from 'crawlee';

import ragWebBrowserInputSchema from '../actors/apify_rag-web-browser/.actor/input_schema.json' with { type: 'json' };

export type InputSchema = typeof ragWebBrowserInputSchema;

/**
 * Names of the pay-per-event events a mini-actor charges for. They must match the events configured in
 * the Actor's monetization settings in Apify Console exactly, or the platform rejects the charge. An
 * event that is not listed here is never charged.
 *
 * Starting the Actor is deliberately absent: that is the platform's own `apify-actor-start`, which it
 * charges by itself and which an Actor must not charge for.
 */
export interface ChargeEvents {
    /** Charged once per search query, in both modes, however many result pages it takes. */
    search: string;
    /** Charged once per fetched page, in both modes, whichever crawler handled it. */
    fetch: string;
}

export interface MiniActor {
    name: string;
    inputSchema: InputSchema;
    chargeEvents: ChargeEvents;
}

const MINI_ACTORS: Record<string, MiniActor> = {
    'rag-web-browser': {
        name: 'rag-web-browser',
        inputSchema: ragWebBrowserInputSchema,
        chargeEvents: {
            search: 'search',
            fetch: 'fetch',
        },
    },
};

export function getMiniActor(): MiniActor {
    const actorKey = process.env.ACTOR_FULL_NAME?.split('/')[1];
    const miniActor = actorKey ? MINI_ACTORS[actorKey] : undefined;

    if (!miniActor) {
        log.warning(`The ACTOR_FULL_NAME ${process.env.ACTOR_FULL_NAME} environment variable is not set to a known value. Please report to the developers.`);
        throw new Error('Unknown mini-actor');
    }

    return miniActor;
}
