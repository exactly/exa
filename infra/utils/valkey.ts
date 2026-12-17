// cspell:ignore highcpu highmem pico xlarge
import { object, picklist } from "valibot";

export default object({
  nodeType: picklist([
    "CUSTOM_MICRO",
    "CUSTOM_MINI",
    "CUSTOM_PICO",
    "HIGHCPU_MEDIUM",
    "HIGHMEM_2XLARGE",
    "HIGHMEM_MEDIUM",
    "HIGHMEM_XLARGE",
    "SHARED_CORE_NANO",
    "STANDARD_LARGE",
    "STANDARD_SMALL",
  ]),
});
