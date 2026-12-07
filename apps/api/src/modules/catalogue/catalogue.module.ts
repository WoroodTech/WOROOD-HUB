/**
 * The catalogue tier.
 *
 * Its own module because it is its own tier: `cat_` sits beside `core_` rather
 * than inside Warehouse, so that Warehouse, Sales and anything after them can
 * reference an item without a cross-module foreign key. That rule — zero
 * cross-module FKs — has held across seven modules and fifty-seven migrations,
 * and the Item Master is exactly the table that would have broken it.
 *
 * **No controller yet, on purpose.** The services below are complete and
 * tested, but exposing them over HTTP means permission keys, hub-registry
 * entries and a frontend contract — portal surface area, added while the
 * Google Sheet is still the source of truth and the Item Master has no items
 * in it. That is a separate, deliberate step and it is better taken when the
 * catalogue is being populated rather than before.
 */
import { Module } from '@nestjs/common';
import { CatalogueMaterialsService } from './materials.service';
import { CatalogueItemsService } from './items.service';
import { CatalogueSkuService } from './sku.service';

@Module({
  providers: [CatalogueMaterialsService, CatalogueItemsService, CatalogueSkuService],
  exports: [CatalogueMaterialsService, CatalogueItemsService, CatalogueSkuService],
})
export class CatalogueModule {}

export { CatalogueMaterialsService } from './materials.service';
export { CatalogueItemsService } from './items.service';
export { CatalogueSkuService, splitSku, format, NEW_SKU_PREFIX, MAX_COUNT } from './sku.service';
