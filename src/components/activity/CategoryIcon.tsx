import React from "react";

import type { IconProps } from "@tamagui/helpers-icon";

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
  const Icon = icons[categoryIcon(mcc)];
  return <Icon {...properties} />;
}

export function categoryIcon(mcc: string | undefined) {
  return (
    categories.find(([, ...codes]) =>
      codes.some((code) =>
        typeof code === "number" ? code === Number(mcc) : Number(mcc) >= code[0] && Number(mcc) <= code[1],
      ),
    )?.[0] ?? "ShoppingCart"
  );
}

const categories: [keyof typeof icons, ...([number, number] | number)[]][] = [
  ["Plane", [3000, 3350], 4511],
  ["PlaneTakeoff", 4582],
  ["Car", [3351, 3500], 7512, 8675],
  ["Hotel", [3501, 3999], 7011, 7012],
  ["Tent", 7032, 7033, 5998],
  ["TrainFront", 4011, 4112],
  ["Bus", 4111, 4131],
  ["Ticket", 4789],
  ["CarTaxiFront", 4121],
  ["Ambulance", 4119],
  ["Ship", 4411],
  ["Sailboat", 4457, 5551],
  ["Anchor", 4468],
  ["Truck", 4214, 7513, 7549],
  ["Package", 4215, 5099, 5199, 5964, 5965, 5969],
  ["Warehouse", 4225, 5200, 5300],
  ["Luggage", 4722, 5948, 5962],
  ["Map", 4723],
  ["Route", 4784],
  ["Smartphone", 4812],
  ["Phone", 4814, 4815, 5966, 5967],
  ["Globe", 4816],
  ["RadioTower", 4821],
  ["Send", 4829, [6534, 6538]],
  ["Tv", 4899, 5732],
  ["FileChartColumn", 4900],
  ["Armchair", 5021],
  ["BrickWall", 5039],
  ["Axe", 5211],
  ["Printer", 5044, 7338],
  ["Computer", 5045],
  ["Store", 5046, 5311, 5499],
  ["Stethoscope", 5047, 8011, 8099],
  ["Anvil", 5051],
  ["Cpu", 5065],
  ["Hammer", 5072, 5251],
  ["Toilet", 5074],
  ["Wrench", 5531, 7531, 7534, 7538, 7699],
  ["Factory", 5085],
  ["Gem", 5094, 5944],
  ["Pencil", 5111, 5943],
  ["Pill", 5122, 5912],
  ["Scissors", 5131, 5697, 5949, 7230],
  ["Shirt", 5137, 5611, 5621, 5651, 5655, 5681, 5691, 7216, 7296],
  ["Footprints", 5139, 5661, 7251, 8049],
  ["FlaskConical", 5169, 8734],
  ["Fuel", 5172, 5541, 5542, 5983],
  ["BookOpen", 5192, 5942, 8241],
  ["Flower", 5193, 5992],
  ["Paintbrush", 5198],
  ["PaintRoller", 5231],
  ["Sprout", 5261],
  ["Caravan", 5271, 5561, 5592, 7519],
  ["Tag", 5310],
  ["ShoppingBag", 5309, 5331, 5399, 7278],
  ["ShoppingBasket", 5411],
  ["Beef", 5422],
  ["Candy", 5441],
  ["Milk", 5451],
  ["Croissant", 5462],
  ["CarFront", 5511, 5521, 5599],
  ["Cog", 5532, 5533],
  ["PlugZap", 5552],
  ["Motorbike", 5571],
  ["Snowflake", 5598],
  ["Handbag", 5631],
  ["Baby", 5641, 8351],
  ["Watch", 5699, 7631],
  ["Sofa", 5712, 7641],
  ["Blinds", 5714],
  ["Flame", 5718, 7692],
  ["Lamp", 5719],
  ["Grid2X2", 5713],
  ["Refrigerator", 5722],
  ["Guitar", 5733],
  ["AppWindow", 5734, 5817],
  ["Disc3", 5735],
  ["ChefHat", 5811],
  ["Utensils", 5812],
  ["Martini", 5813],
  ["Hamburger", 5814],
  ["Film", 5815, 7841],
  ["Gamepad2", 5816, 7993],
  ["CloudDownload", 5818],
  ["Wine", 5921],
  ["Recycle", 5931, 5935],
  ["Amphora", 5932, 5937],
  ["Scale", 5933],
  ["Bike", 5940],
  ["Dumbbell", 5941, 7997],
  ["ToyBrick", 5945],
  ["Camera", 5946, 7221, 7333],
  ["Gift", 5947],
  ["GlassWater", 5950],
  ["DoorOpen", 5963],
  ["CalendarSync", 5968],
  ["Palette", 5970],
  ["Frame", 5971],
  ["Church", 5973, 8661],
  ["Ear", 5975],
  ["Accessibility", 5976],
  ["Sparkles", 5977],
  ["Keyboard", 5978, 7339],
  ["Cigarette", 5993],
  ["Newspaper", 5994],
  ["PawPrint", 5995, 742],
  ["Waves", 5996],
  ["Landmark", 6012, 9399, 9405],
  ["Banknote", 6011, 6010, 6050],
  ["ChartCandlestick", 6211],
  ["House", 6513],
  ["Wallet", 6529, 6530, 6540],
  ["WashingMachine", 7210, 7211],
  ["SprayCan", 7217, 7349],
  ["Flower2", 7261],
  ["Calculator", 7276, 8931],
  ["MessagesSquare", 7277],
  ["Hand", 7297],
  ["Megaphone", 7311],
  ["FileText", 7321],
  ["Bug", 7342],
  ["Briefcase", 7361, 7399, 8999],
  ["BriefcaseBusiness", 7392],
  ["MonitorCog", 7379],
  ["Forklift", 7394],
  ["Image", 7395],
  ["SquareParking", 7523],
  ["PaintBucket", 7535],
  ["Droplets", 7542],
  ["Screwdriver", 7622],
  ["AirVent", 7623],
  ["Plug", 7629],
  ["Dices", 7801, 7995, 7800, 9406],
  ["Trophy", 7802, 7941],
  ["Clapperboard", 7829, 7832],
  ["Music", 7911, 7929],
  ["Drama", 7922],
  ["FerrisWheel", 7991, 7996],
  ["Joystick", 7994],
  ["Fish", 7998],
  ["Tickets", 7999],
  ["Smile", 8021],
  ["Bone", 8031, 8041],
  ["Glasses", 8043, 8042],
  ["HeartHandshake", 8050],
  ["Hospital", 8062],
  ["Microscope", 8071],
  ["School", 8211],
  ["GraduationCap", 8220, 8244, 8299, 8249],
  ["HandHeart", 8398],
  ["Users", 8641, 8699],
  ["Vote", 8651],
  ["DraftingCompass", 8911],
  ["Gavel", 8111, 9211, 9222, 9223],
  ["ReceiptText", 9311],
  ["Mail", 9402],
  ["Cloud", 7372],
  ["Bath", 7298],
  ["GolfBall", 7992],
  ["Umbrella", 5960, 6300],
  ["Cctv", 7393],
  ["Database", 7375],
  ["MessageCircleHeart", 7273],
  ["Bitcoin", 6051],
  ["Stamp", 5972],
  ["Receipt", 6532, 6533],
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
