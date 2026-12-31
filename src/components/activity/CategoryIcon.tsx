import React from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";

import type { IconProps } from "@tamagui/helpers-icon";
import { View } from "tamagui";

import { Accessibility } from "../../generated/icons/Accessibility";
import { AirVent } from "../../generated/icons/AirVent";
import { Ambulance } from "../../generated/icons/Ambulance";
import { Amphora } from "../../generated/icons/Amphora";
import { Anchor } from "../../generated/icons/Anchor";
import { Anvil } from "../../generated/icons/Anvil";
import { AppWindow } from "../../generated/icons/AppWindow";
import { Armchair } from "../../generated/icons/Armchair";
import { Axe } from "../../generated/icons/Axe";
import { Baby } from "../../generated/icons/Baby";
import { Banknote } from "../../generated/icons/Banknote";
import { Bath } from "../../generated/icons/Bath";
import { Beef } from "../../generated/icons/Beef";
import { Bike } from "../../generated/icons/Bike";
import { Bitcoin } from "../../generated/icons/Bitcoin";
import { Blinds } from "../../generated/icons/Blinds";
import { Bone } from "../../generated/icons/Bone";
import { BookOpen } from "../../generated/icons/BookOpen";
import { BrickWall } from "../../generated/icons/BrickWall";
import { Briefcase } from "../../generated/icons/Briefcase";
import { BriefcaseBusiness } from "../../generated/icons/BriefcaseBusiness";
import { Bug } from "../../generated/icons/Bug";
import { Bus } from "../../generated/icons/Bus";
import { Calculator } from "../../generated/icons/Calculator";
import { CalendarSync } from "../../generated/icons/CalendarSync";
import { Camera } from "../../generated/icons/Camera";
import { Candy } from "../../generated/icons/Candy";
import { Car } from "../../generated/icons/Car";
import { Caravan } from "../../generated/icons/Caravan";
import { CarFront } from "../../generated/icons/CarFront";
import { CarTaxiFront } from "../../generated/icons/CarTaxiFront";
import { Cctv } from "../../generated/icons/Cctv";
import { ChartCandlestick } from "../../generated/icons/ChartCandlestick";
import { ChefHat } from "../../generated/icons/ChefHat";
import { Church } from "../../generated/icons/Church";
import { Cigarette } from "../../generated/icons/Cigarette";
import { Clapperboard } from "../../generated/icons/Clapperboard";
import { Cloud } from "../../generated/icons/Cloud";
import { CloudDownload } from "../../generated/icons/CloudDownload";
import { Cog } from "../../generated/icons/Cog";
import { Computer } from "../../generated/icons/Computer";
import { Cpu } from "../../generated/icons/Cpu";
import { Croissant } from "../../generated/icons/Croissant";
import { Database } from "../../generated/icons/Database";
import { Dices } from "../../generated/icons/Dices";
import { Disc3 } from "../../generated/icons/Disc3";
import { DoorOpen } from "../../generated/icons/DoorOpen";
import { DraftingCompass } from "../../generated/icons/DraftingCompass";
import { Drama } from "../../generated/icons/Drama";
import { Droplets } from "../../generated/icons/Droplets";
import { Dumbbell } from "../../generated/icons/Dumbbell";
import { Ear } from "../../generated/icons/Ear";
import { Factory } from "../../generated/icons/Factory";
import { FerrisWheel } from "../../generated/icons/FerrisWheel";
import { FileChartColumn } from "../../generated/icons/FileChartColumn";
import { FileText } from "../../generated/icons/FileText";
import { Film } from "../../generated/icons/Film";
import { Fish } from "../../generated/icons/Fish";
import { Flame } from "../../generated/icons/Flame";
import { FlaskConical } from "../../generated/icons/FlaskConical";
import { Flower } from "../../generated/icons/Flower";
import { Flower2 } from "../../generated/icons/Flower2";
import { Footprints } from "../../generated/icons/Footprints";
import { Forklift } from "../../generated/icons/Forklift";
import { Frame } from "../../generated/icons/Frame";
import { Fuel } from "../../generated/icons/Fuel";
import { Gamepad2 } from "../../generated/icons/Gamepad2";
import { Gavel } from "../../generated/icons/Gavel";
import { Gem } from "../../generated/icons/Gem";
import { Gift } from "../../generated/icons/Gift";
import { Glasses } from "../../generated/icons/Glasses";
import { GlassWater } from "../../generated/icons/GlassWater";
import { Globe } from "../../generated/icons/Globe";
import { GolfBall } from "../../generated/icons/GolfBall";
import { GraduationCap } from "../../generated/icons/GraduationCap";
import { Grid2X2 } from "../../generated/icons/Grid2X2";
import { Guitar } from "../../generated/icons/Guitar";
import { Hamburger } from "../../generated/icons/Hamburger";
import { Hammer } from "../../generated/icons/Hammer";
import { Hand } from "../../generated/icons/Hand";
import { Handbag } from "../../generated/icons/Handbag";
import { HandHeart } from "../../generated/icons/HandHeart";
import { HeartHandshake } from "../../generated/icons/HeartHandshake";
import { Hospital } from "../../generated/icons/Hospital";
import { Hotel } from "../../generated/icons/Hotel";
import { House } from "../../generated/icons/House";
import { Image } from "../../generated/icons/Image";
import { Joystick } from "../../generated/icons/Joystick";
import { Keyboard } from "../../generated/icons/Keyboard";
import { Lamp } from "../../generated/icons/Lamp";
import { Landmark } from "../../generated/icons/Landmark";
import { Luggage } from "../../generated/icons/Luggage";
import { Mail } from "../../generated/icons/Mail";
import { Map } from "../../generated/icons/Map";
import { Martini } from "../../generated/icons/Martini";
import { Megaphone } from "../../generated/icons/Megaphone";
import { MessageCircleHeart } from "../../generated/icons/MessageCircleHeart";
import { MessagesSquare } from "../../generated/icons/MessagesSquare";
import { Microscope } from "../../generated/icons/Microscope";
import { Milk } from "../../generated/icons/Milk";
import { MonitorCog } from "../../generated/icons/MonitorCog";
import { Motorbike } from "../../generated/icons/Motorbike";
import { Music } from "../../generated/icons/Music";
import { Newspaper } from "../../generated/icons/Newspaper";
import { Package } from "../../generated/icons/Package";
import { Paintbrush } from "../../generated/icons/Paintbrush";
import { PaintBucket } from "../../generated/icons/PaintBucket";
import { PaintRoller } from "../../generated/icons/PaintRoller";
import { Palette } from "../../generated/icons/Palette";
import { PawPrint } from "../../generated/icons/PawPrint";
import { Pencil } from "../../generated/icons/Pencil";
import { Phone } from "../../generated/icons/Phone";
import { Pill } from "../../generated/icons/Pill";
import { Plane } from "../../generated/icons/Plane";
import { PlaneTakeoff } from "../../generated/icons/PlaneTakeoff";
import { Plug } from "../../generated/icons/Plug";
import { PlugZap } from "../../generated/icons/PlugZap";
import { Printer } from "../../generated/icons/Printer";
import { RadioTower } from "../../generated/icons/RadioTower";
import { Receipt } from "../../generated/icons/Receipt";
import { ReceiptText } from "../../generated/icons/ReceiptText";
import { Recycle } from "../../generated/icons/Recycle";
import { Refrigerator } from "../../generated/icons/Refrigerator";
import { Route } from "../../generated/icons/Route";
import { Sailboat } from "../../generated/icons/Sailboat";
import { Scale } from "../../generated/icons/Scale";
import { School } from "../../generated/icons/School";
import { Scissors } from "../../generated/icons/Scissors";
import { Screwdriver } from "../../generated/icons/Screwdriver";
import { Send } from "../../generated/icons/Send";
import { Ship } from "../../generated/icons/Ship";
import { Shirt } from "../../generated/icons/Shirt";
import { ShoppingBag } from "../../generated/icons/ShoppingBag";
import { ShoppingBasket } from "../../generated/icons/ShoppingBasket";
import { ShoppingCart } from "../../generated/icons/ShoppingCart";
import { Smartphone } from "../../generated/icons/Smartphone";
import { Smile } from "../../generated/icons/Smile";
import { Snowflake } from "../../generated/icons/Snowflake";
import { Sofa } from "../../generated/icons/Sofa";
import { Sparkles } from "../../generated/icons/Sparkles";
import { SprayCan } from "../../generated/icons/SprayCan";
import { Sprout } from "../../generated/icons/Sprout";
import { SquareParking } from "../../generated/icons/SquareParking";
import { Stamp } from "../../generated/icons/Stamp";
import { Stethoscope } from "../../generated/icons/Stethoscope";
import { Store } from "../../generated/icons/Store";
import { Tag } from "../../generated/icons/Tag";
import { Tent } from "../../generated/icons/Tent";
import { Ticket } from "../../generated/icons/Ticket";
import { Tickets } from "../../generated/icons/Tickets";
import { Toilet } from "../../generated/icons/Toilet";
import { ToyBrick } from "../../generated/icons/ToyBrick";
import { TrainFront } from "../../generated/icons/TrainFront";
import { Trophy } from "../../generated/icons/Trophy";
import { Truck } from "../../generated/icons/Truck";
import { Tv } from "../../generated/icons/Tv";
import { Umbrella } from "../../generated/icons/Umbrella";
import { Users } from "../../generated/icons/Users";
import { Utensils } from "../../generated/icons/Utensils";
import { Vote } from "../../generated/icons/Vote";
import { Wallet } from "../../generated/icons/Wallet";
import { Warehouse } from "../../generated/icons/Warehouse";
import { WashingMachine } from "../../generated/icons/WashingMachine";
import { Watch } from "../../generated/icons/Watch";
import { Waves } from "../../generated/icons/Waves";
import { Wine } from "../../generated/icons/Wine";
import { Wrench } from "../../generated/icons/Wrench";

export default function CategoryIcon({ mcc, ...properties }: IconProps & { mcc: string | undefined }) {
  const { t } = useTranslation();
  const [name, label] = category(mcc);
  const Icon = icons[name];
  return (
    <View accessible role="img" aria-label={t(label)}>
      <View {...(Platform.OS === "web" && { title: t(label) })}>
        <Icon {...properties} />
      </View>
    </View>
  );
}

export function category(mcc: string | undefined) {
  return (
    categories.find((entry) =>
      entry.some((code) =>
        Array.isArray(code) ? Number(mcc) >= code[0] && Number(mcc) <= code[1] : code === Number(mcc),
      ),
    ) ?? (["ShoppingCart", "Purchase"] as const)
  );
}

const categories: [keyof typeof icons, string, ...([number, number] | number)[]][] = [
  ["Plane", "Airline", [3000, 3350], 4511],
  ["PlaneTakeoff", "Airport", 4582],
  ["Car", "Car rental", [3351, 3500], 7512],
  ["Car", "Auto club", 8675],
  ["Hotel", "Hotel", [3501, 3999], 7011],
  ["Hotel", "Timeshare", 7012],
  ["Tent", "Camping", 7032, 7033, 5998],
  ["TrainFront", "Train", 4011, 4112],
  ["Bus", "Bus and transit", 4111, 4131],
  ["Ticket", "Transportation", 4789],
  ["CarTaxiFront", "Taxi and ride sharing", 4121],
  ["Ambulance", "Ambulance", 4119],
  ["Ship", "Cruise", 4411],
  ["Sailboat", "Boats", 4457, 5551],
  ["Anchor", "Marina", 4468],
  ["Truck", "Trucks and towing", 4214, 7513, 7549],
  ["Package", "Courier", 4215],
  ["Package", "Wholesale", 5099, 5199],
  ["Package", "Mail order", 5964, 5965, 5969],
  ["Warehouse", "Storage", 4225],
  ["Warehouse", "Home improvement store", 5200],
  ["Warehouse", "Wholesale club", 5300],
  ["Luggage", "Travel agency", 4722, 5962],
  ["Luggage", "Luggage and leather goods", 5948],
  ["Map", "Tour operator", 4723],
  ["Route", "Tolls", 4784],
  ["Smartphone", "Phone store", 4812],
  ["Phone", "Phone service", 4814, 4815],
  ["Phone", "Telemarketing", 5966, 5967],
  ["Globe", "Online services", 4816],
  ["RadioTower", "Telegraph service", 4821],
  ["Send", "Money transfer", 4829, [6534, 6538]],
  ["Tv", "TV and streaming", 4899],
  ["Tv", "Electronics", 5732],
  ["FileChartColumn", "Utilities", 4900],
  ["Armchair", "Office furniture", 5021],
  ["BrickWall", "Construction materials", 5039],
  ["Axe", "Lumber and building supplies", 5211],
  ["Printer", "Printing and copying", 5044, 7338],
  ["Computer", "Computers", 5045],
  ["Store", "Commercial equipment", 5046],
  ["Store", "Department store", 5311],
  ["Store", "Convenience store", 5499],
  ["Stethoscope", "Medical supplies", 5047],
  ["Stethoscope", "Medical care", 8011, 8099],
  ["Anvil", "Metals", 5051],
  ["Cpu", "Electrical parts", 5065],
  ["Hammer", "Hardware and tools", 5072, 5251],
  ["Toilet", "Plumbing supplies", 5074],
  ["Wrench", "Auto supplies", 5531],
  ["Wrench", "Auto repair", 7531, 7534, 7538],
  ["Wrench", "Repair shop", 7699],
  ["Factory", "Industrial supplies", 5085],
  ["Gem", "Jewelry", 5094, 5944],
  ["Pencil", "Stationery", 5111, 5943],
  ["Pill", "Pharmacy", 5122, 5912],
  ["Scissors", "Fabric and sewing", 5131, 5949],
  ["Scissors", "Tailor", 5697],
  ["Scissors", "Hair and beauty salon", 7230],
  ["Shirt", "Clothing", 5137, 5611, 5621, 5651, 5655, 5681, 5691],
  ["Shirt", "Dry cleaning", 7216],
  ["Shirt", "Clothing rental", 7296],
  ["Footprints", "Shoes", 5139, 5661],
  ["Footprints", "Shoe repair", 7251],
  ["Footprints", "Podiatrist", 8049],
  ["FlaskConical", "Chemicals", 5169],
  ["FlaskConical", "Testing laboratory", 8734],
  ["Fuel", "Fuel", 5172, 5541, 5542, 5983],
  ["BookOpen", "Books", 5192, 5942],
  ["BookOpen", "Distance learning", 8241],
  ["Flower", "Florist", 5193, 5992],
  ["Paintbrush", "Paint supplies", 5198],
  ["PaintRoller", "Paint, glass and wallpaper", 5231],
  ["Sprout", "Garden center", 5261],
  ["Caravan", "Motor homes and trailers", 5271, 5561, 5592, 7519],
  ["Tag", "Discount store", 5310],
  ["ShoppingBag", "Duty-free store", 5309],
  ["ShoppingBag", "General store", 5331, 5399],
  ["ShoppingBag", "Shopping service", 7278],
  ["ShoppingBasket", "Supermarket", 5411],
  ["Beef", "Butcher", 5422],
  ["Candy", "Candy store", 5441],
  ["Milk", "Dairy", 5451],
  ["Croissant", "Bakery", 5462],
  ["CarFront", "Vehicle dealer", 5511, 5521, 5599],
  ["Cog", "Auto parts", 5532, 5533],
  ["PlugZap", "Electric vehicle charging", 5552],
  ["Motorbike", "Motorcycles", 5571],
  ["Snowflake", "Snowmobiles", 5598],
  ["Handbag", "Accessories", 5631],
  ["Baby", "Children's clothing", 5641],
  ["Baby", "Child care", 8351],
  ["Watch", "Accessories", 5699],
  ["Watch", "Watch and jewelry repair", 7631],
  ["Sofa", "Furniture", 5712],
  ["Sofa", "Furniture repair", 7641],
  ["Blinds", "Curtains and upholstery", 5714],
  ["Flame", "Fireplaces", 5718],
  ["Flame", "Welding", 7692],
  ["Lamp", "Home goods", 5719],
  ["Grid2X2", "Flooring", 5713],
  ["Refrigerator", "Home appliances", 5722],
  ["Guitar", "Musical instruments", 5733],
  ["AppWindow", "Software", 5734, 5817],
  ["Disc3", "Record store", 5735],
  ["ChefHat", "Catering", 5811],
  ["Utensils", "Restaurant", 5812],
  ["Martini", "Bar", 5813],
  ["Hamburger", "Fast food", 5814],
  ["Film", "Digital media", 5815],
  ["Film", "Video rental", 7841],
  ["Gamepad2", "Video games", 5816, 7993],
  ["CloudDownload", "Digital goods", 5818],
  ["Wine", "Liquor store", 5921],
  ["Recycle", "Secondhand store", 5931],
  ["Recycle", "Salvage yard", 5935],
  ["Amphora", "Antiques", 5932, 5937],
  ["Scale", "Pawn shop", 5933],
  ["Bike", "Bicycles", 5940],
  ["Dumbbell", "Sporting goods", 5941],
  ["Dumbbell", "Gyms and clubs", 7997],
  ["ToyBrick", "Toys and games", 5945],
  ["Camera", "Photography", 5946, 7221, 7333],
  ["Gift", "Gift shop", 5947],
  ["GlassWater", "Glassware", 5950],
  ["DoorOpen", "Door-to-door sales", 5963],
  ["CalendarSync", "Subscription", 5968],
  ["Palette", "Art supplies", 5970],
  ["Frame", "Art gallery", 5971],
  ["Church", "Religious goods", 5973],
  ["Church", "Religious organization", 8661],
  ["Ear", "Hearing aids", 5975],
  ["Accessibility", "Orthopedic goods", 5976],
  ["Sparkles", "Cosmetics", 5977],
  ["Keyboard", "Typewriters", 5978],
  ["Keyboard", "Secretarial services", 7339],
  ["Cigarette", "Tobacco shop", 5993],
  ["Newspaper", "Newsstand", 5994],
  ["PawPrint", "Pet shop", 5995],
  ["PawPrint", "Veterinarian", 742],
  ["Waves", "Swimming pools", 5996],
  ["Landmark", "Financial services", 6012],
  ["Landmark", "Government services", 9399, 9405],
  ["Banknote", "Cash", 6011, 6010, 6050],
  ["ChartCandlestick", "Investments", 6211],
  ["House", "Real estate", 6513],
  ["Wallet", "Wallet top-up", 6529, 6530, 6540],
  ["WashingMachine", "Laundry", 7210, 7211],
  ["SprayCan", "Cleaning services", 7217, 7349],
  ["Flower2", "Funeral services", 7261],
  ["Calculator", "Accounting and taxes", 7276, 8931],
  ["MessagesSquare", "Counseling", 7277],
  ["Hand", "Massage", 7297],
  ["Megaphone", "Advertising", 7311],
  ["FileText", "Credit reports", 7321],
  ["Bug", "Pest control", 7342],
  ["Briefcase", "Employment agency", 7361],
  ["Briefcase", "Professional services", 7399, 8999],
  ["BriefcaseBusiness", "Consulting", 7392],
  ["MonitorCog", "Computer repair", 7379],
  ["Forklift", "Equipment rental", 7394],
  ["Image", "Photo printing", 7395],
  ["SquareParking", "Parking", 7523],
  ["PaintBucket", "Car painting", 7535],
  ["Droplets", "Car wash", 7542],
  ["Screwdriver", "Electronics repair", 7622],
  ["AirVent", "Air conditioning repair", 7623],
  ["Plug", "Appliance repair", 7629],
  ["Dices", "Betting and lottery", 7801, 7995, 7800, 9406],
  ["Trophy", "Sports and racing", 7802, 7941],
  ["Clapperboard", "Movies", 7829, 7832],
  ["Music", "Music and dance", 7911, 7929],
  ["Drama", "Theater and concerts", 7922],
  ["FerrisWheel", "Attractions and theme parks", 7991, 7996],
  ["Joystick", "Arcade", 7994],
  ["Fish", "Aquarium", 7998],
  ["Tickets", "Recreation", 7999],
  ["Smile", "Dentist", 8021],
  ["Bone", "Osteopath", 8031],
  ["Bone", "Chiropractor", 8041],
  ["Glasses", "Eye care", 8043, 8042],
  ["HeartHandshake", "Nursing care", 8050],
  ["Hospital", "Hospital", 8062],
  ["Microscope", "Medical laboratory", 8071],
  ["School", "School", 8211],
  ["GraduationCap", "Education", 8220, 8244, 8299, 8249],
  ["HandHeart", "Charity", 8398],
  ["Users", "Membership organization", 8641, 8699],
  ["Vote", "Political organization", 8651],
  ["DraftingCompass", "Architecture and engineering", 8911],
  ["Gavel", "Legal services", 8111],
  ["Gavel", "Courts and fines", 9211, 9222, 9223],
  ["ReceiptText", "Taxes", 9311],
  ["Mail", "Postal service", 9402],
  ["Cloud", "Software services", 7372],
  ["Bath", "Spa", 7298],
  ["GolfBall", "Golf course", 7992],
  ["Umbrella", "Insurance", 5960, 6300],
  ["Cctv", "Security services", 7393],
  ["Database", "Information services", 7375],
  ["MessageCircleHeart", "Dating service", 7273],
  ["Bitcoin", "Crypto", 6051],
  ["Stamp", "Stamps and coins", 5972],
  ["Receipt", "Payment", 6532, 6533],
];

const icons = {
  Accessibility,
  AirVent,
  Ambulance,
  Amphora,
  Anchor,
  Anvil,
  AppWindow,
  Armchair,
  Axe,
  Baby,
  Banknote,
  Bath,
  Beef,
  Bike,
  Bitcoin,
  Blinds,
  Bone,
  BookOpen,
  BrickWall,
  Briefcase,
  BriefcaseBusiness,
  Bug,
  Bus,
  Calculator,
  CalendarSync,
  Camera,
  Candy,
  Car,
  Caravan,
  CarFront,
  CarTaxiFront,
  Cctv,
  ChartCandlestick,
  ChefHat,
  Church,
  Cigarette,
  Clapperboard,
  Cloud,
  CloudDownload,
  Cog,
  Computer,
  Cpu,
  Croissant,
  Database,
  Dices,
  Disc3,
  DoorOpen,
  DraftingCompass,
  Drama,
  Droplets,
  Dumbbell,
  Ear,
  Factory,
  FerrisWheel,
  FileChartColumn,
  FileText,
  Film,
  Fish,
  Flame,
  FlaskConical,
  Flower,
  Flower2,
  Footprints,
  Forklift,
  Frame,
  Fuel,
  Gamepad2,
  Gavel,
  Gem,
  Gift,
  Glasses,
  GlassWater,
  Globe,
  GolfBall,
  GraduationCap,
  Grid2X2,
  Guitar,
  Hamburger,
  Hammer,
  Hand,
  Handbag,
  HandHeart,
  HeartHandshake,
  Hospital,
  Hotel,
  House,
  Image,
  Joystick,
  Keyboard,
  Lamp,
  Landmark,
  Luggage,
  Mail,
  Map,
  Martini,
  Megaphone,
  MessageCircleHeart,
  MessagesSquare,
  Microscope,
  Milk,
  MonitorCog,
  Motorbike,
  Music,
  Newspaper,
  Package,
  Paintbrush,
  PaintBucket,
  PaintRoller,
  Palette,
  PawPrint,
  Pencil,
  Phone,
  Pill,
  Plane,
  PlaneTakeoff,
  Plug,
  PlugZap,
  Printer,
  RadioTower,
  Receipt,
  ReceiptText,
  Recycle,
  Refrigerator,
  Route,
  Sailboat,
  Scale,
  School,
  Scissors,
  Screwdriver,
  Send,
  Ship,
  Shirt,
  ShoppingBag,
  ShoppingBasket,
  ShoppingCart,
  Smartphone,
  Smile,
  Snowflake,
  Sofa,
  Sparkles,
  SprayCan,
  Sprout,
  SquareParking,
  Stamp,
  Stethoscope,
  Store,
  Tag,
  Tent,
  Ticket,
  Tickets,
  Toilet,
  ToyBrick,
  TrainFront,
  Trophy,
  Truck,
  Tv,
  Umbrella,
  Users,
  Utensils,
  Vote,
  Wallet,
  Warehouse,
  WashingMachine,
  Watch,
  Waves,
  Wine,
  Wrench,
};
