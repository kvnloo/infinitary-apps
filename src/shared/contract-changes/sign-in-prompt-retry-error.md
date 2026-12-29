# A sign-in prompt's retry reason

A sign-in prompt (`authPromptSchema`, `src/shared/providers.ts`) adds an optional `error`: the provider's own words explaining why the previous answer was refused when the prompt asks again, such as an incomplete pasted code during Claude sign-in.
A side from before ignores it and shows the prompt without the error line as it did.
