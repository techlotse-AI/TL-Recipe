import express from 'express';
import { asyncHandler, notFound } from '../errors.js';
import { recipeInputSchema, recipeTranslationRequestSchema, shareRequestSchema } from '../validation.js';
import {
  addRecipeTranslations,
  createRecipe,
  deleteRecipe,
  disableRecipeShare,
  enableRecipeShare,
  getRecipe,
  isRecipeId,
  listRecipes,
  setRecipeNutrition,
  toAnonymousRecipe,
  updateRecipe
} from '../services/recipeStore.js';
import { estimateRecipeNutritionWithOpenAi, translateRecipeWithOpenAi } from '../services/aiService.js';

export const recipesRouter = express.Router();

recipesRouter.param('id', (req, res, next, id) => {
  next(isRecipeId(id) ? undefined : notFound('Recipe not found'));
});

function forViewer(req, recipe) {
  return req.isAuthenticated ? recipe : toAnonymousRecipe(recipe);
}

recipesRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const tags = req.query.tags ? String(req.query.tags).split(',') : [];
    const categories = req.query.categories ? String(req.query.categories).split(',') : [];
    const recipes = await listRecipes({ search: req.query.search || '', tags, categories });
    res.json({ recipes: recipes.map((recipe) => forViewer(req, recipe)) });
  })
);

recipesRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    res.json({ recipe: forViewer(req, await getRecipe(req.params.id)) });
  })
);

recipesRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const input = recipeInputSchema.parse(req.body);
    res.status(201).json({ recipe: await createRecipe(input) });
  })
);

recipesRouter.put(
  '/:id',
  asyncHandler(async (req, res) => {
    const input = recipeInputSchema.parse(req.body);
    res.json({ recipe: await updateRecipe(req.params.id, input) });
  })
);

recipesRouter.post(
  '/:id/translations',
  asyncHandler(async (req, res) => {
    const input = recipeTranslationRequestSchema.parse(req.body);
    const recipe = await getRecipe(req.params.id);
    const result = await translateRecipeWithOpenAi({ recipe, languages: input.languages });
    res.json({
      recipe: await addRecipeTranslations(req.params.id, result.translations, result.llmUsage),
      translatedLanguages: Object.keys(result.translations)
    });
  })
);

recipesRouter.post(
  '/:id/nutrition',
  asyncHandler(async (req, res) => {
    const recipe = await getRecipe(req.params.id);
    const result = await estimateRecipeNutritionWithOpenAi({ recipe });
    res.json({ recipe: await setRecipeNutrition(req.params.id, result.nutrition, result.llmUsage) });
  })
);

recipesRouter.post(
  '/:id/share',
  asyncHandler(async (req, res) => {
    const { expiresInHours } = shareRequestSchema.parse(req.body || {});
    // Idempotent: enabling an already-shared recipe returns the same token.
    res.json(await enableRecipeShare(req.params.id, expiresInHours));
  })
);

recipesRouter.delete(
  '/:id/share',
  asyncHandler(async (req, res) => {
    res.json(await disableRecipeShare(req.params.id));
  })
);

recipesRouter.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    await deleteRecipe(req.params.id);
    res.status(204).end();
  })
);
