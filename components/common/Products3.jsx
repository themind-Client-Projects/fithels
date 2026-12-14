"use client";
import ProductCard1 from "@/components/productCards/ProductCard1";
import LayoutHandler from "@/components/products/LayoutHandler";
import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import Pagination from "@/components/common/Pagination";
import { useLocale, useTranslations } from "next-intl";

// `value` is the filter key stored on each product (tabFilterOptions2), so it
// stays in English; only the visible label is translated. Translating the
// value too would silently match nothing and empty the grid.
/**
 * Cards per page.
 *
 * Fifteen divides evenly by the 3- and 5-across grids and leaves no orphan row
 * on the 4-across one, so a full page never ends in a single stranded card.
 */
const PAGE_SIZE = 15;

const tabItems = [
  { value: "New Arrivals", labelKey: "newArrivals" },
  { value: "Best Seller", labelKey: "bestSeller" },
  { value: "On Sale", labelKey: "onSale" },
];

export default function Products3({ parentClass = "flat-spacing-3", products = [] }) {
  const locale = useLocale();
  const t = useTranslations("shop");
  const [activeItem, setActiveItem] = useState(tabItems[0].value); // Default the first item as active

  // Column count, same control the shop page uses. 4 matches what this grid
  // rendered before it was switchable. LayoutHandler clamps it down on narrow
  // viewports, so a phone cannot be left on a 4-across grid.
  const [activeLayout, setActiveLayout] = useState(4);

  // Derived, not state. This used to start as `[]` and fill from a 300ms
  // setTimeout inside an effect, which meant the grid was EMPTY in the server
  // HTML and for 300ms after hydration — the whole lower half of the home page
  // jumped down once it appeared, and a crawler saw no products at all.
  const selectedItems = useMemo(
    () => products.filter((elm) => elm.tabFilterOptions2?.includes(activeItem)),
    [products, activeItem]
  );

  const [page, setPage] = useState(1);

  const totalPages = Math.max(1, Math.ceil(selectedItems.length / PAGE_SIZE));

  /**
   * Derived, not corrected in an effect.
   *
   * Switching from a tab on page 3 to one with a single page would otherwise
   * leave the grid empty for a render while an effect caught up. Clamping here
   * means there is no frame where nothing is shown.
   */
  const safePage = Math.min(page, totalPages);

  const visibleItems = useMemo(
    () => selectedItems.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [selectedItems, safePage]
  );

  /** The grid, so paging can bring its top back into view. */
  const gridRef = useRef(null);

  const goToPage = (next) => {
    setPage(next);
    // Page 2 of a 15-card grid starts well above the fold: without this the
    // shopper is left looking at the pager with the new cards off-screen above.
    // `auto` rather than `smooth` — the stylesheet sets smooth scrolling
    // globally, and gliding back up a tall grid takes long enough to read as a
    // glitch.
    gridRef.current?.scrollIntoView({ block: "start", behavior: "auto" });
  };

  // The template drives columns through these classes, so the switcher maps on
  // to them rather than setting grid-template-columns itself — that keeps the
  // responsive step-downs baked into the template stylesheet intact.
  const gridClass =
    activeLayout === 1
      ? "tf-col-1"
      : activeLayout === 2
        ? "tf-col-2"
        : activeLayout === 3
          ? "tf-col-2 lg-col-3"
          : "tf-col-2 lg-col-3 xl-col-4";

  // The fade is now purely cosmetic and only runs when the shopper switches
  // tab. `didMount` keeps it off the first paint, so the initial grid is
  // visible immediately rather than fading in from nothing.
  const didMount = useRef(false);
  useEffect(() => {
    if (!didMount.current) {
      didMount.current = true;
      return;
    }
    const el = document.getElementById("newArrivals");
    if (!el) return;
    el.classList.remove("filtered");
    const timer = setTimeout(() => el.classList.add("filtered"), 300);
    // Cleared on unmount and on a rapid second tab change — without this the
    // stale timer could re-add the class to a node that had moved on.
    return () => clearTimeout(timer);
  }, [activeItem]);
  return (
    <section className={parentClass}>
      <div className="container">
        <div className="flat-animate-tab">
          {/* Tabs and the column switcher share one row. The switcher used to sit
              on its own line inside the tab panel, which left it stranded under
              the tabs and against the opposite edge. */}
          <div className="products-toolbar">
          <ul className="tab-product products-toolbar__tabs" role="tablist">
            {tabItems.map((item) => (
              <li key={item.value} className="nav-tab-item">
                <a
                  href={`#`} // Generate href dynamically
                  className={activeItem === item.value ? "active" : ""}
                  onClick={(e) => {
                    e.preventDefault(); // Prevent default anchor behavior
                    setActiveItem(item.value);
                    // A tab change is a new list; staying on page 3 of the old
                    // one is never what was meant.
                    setPage(1);
                  }}
                >
                  {t(item.labelKey)}
                </a>
              </li>
            ))}
          </ul>
          <ul className="tf-control-layout products-toolbar__layout">
            <LayoutHandler
              activeLayout={activeLayout}
              setActiveLayout={setActiveLayout}
            />
          </ul>
          </div>
          <div className="tab-content">
            <div
              className="tab-pane active show tabFilter filtered"
              id="newArrivals"
              role="tabpanel"
            >
              <div ref={gridRef} className={`tf-grid-layout ${gridClass}`}>
                {visibleItems.map((product) => (
                  <ProductCard1
                    // The database id, not the array index: paging changes what
                    // sits at each position, and an index key would have React
                    // reuse a card's hover state for a different product.
                    key={product.dbId ?? product.id}
                    product={product}
                  />
                ))}
              </div>

              {totalPages > 1 ? (
                <ul className="wg-pagination justify-content-center">
                  <Pagination
                    totalPages={totalPages}
                    currentPage={safePage}
                    onPageChange={goToPage}
                  />
                </ul>
              ) : null}
              <div className="sec-btn text-center">
                <Link href={`/${locale}/shop-default-grid`} className="btn-line">
                  {t("viewProducts")}
                </Link>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
