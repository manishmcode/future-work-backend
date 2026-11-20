import { z } from "zod";

export const libraryItemsQuerySchema = z.object({
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().min(1).max(60).default(24),
    category: z.string().trim().min(1).max(100).optional(),
    search: z.string().trim().max(200).optional(),
    language: z.string().trim().toLowerCase().regex(/^[a-z]{2}$/, "language must be a 2-letter code").optional(),
});

export const libraryCategoriesQuerySchema = z.object({
    language: z.string().trim().toLowerCase().regex(/^[a-z]{2}$/, "language must be a 2-letter code").optional(),
});

export const signedLibraryAssetParamsSchema = z.object({
    token: z.string().trim().min(1, "token is required"),
});
