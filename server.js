require("dotenv").config();
const express = require("express");
const cors = require("cors");
const Stripe = require("stripe");
const axios = require("axios");

const app = express();

// 🔐 Stripe backend (clé SECRÈTE dans .env)
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

// 🌍 CORS
const allowedOrigins = [
  "https://carwash56.com",
  "exp://", // pour Expo en dev si besoin
];

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true); // mobile natif, dev
      if (allowedOrigins.some((o) => origin.startsWith(o))) {
        return callback(null, true);
      }
      return callback(new Error("Origin not allowed by CORS"), false);
    },
  })
);

// ⚠️ Important : raw pour /webhook, JSON pour le reste
app.use((req, res, next) => {
  if (req.originalUrl === "/webhook") {
    next(); // on laissera express.raw dans la route
  } else {
    express.json()(req, res, next);
  }
});

// 💰 Tarifs officiels côté serveur (mêmes prix que dans l'app)
const PRICES = {
  citadine: { interieur: 72, exterieur: 36, complet: 96 },
  berline: { interieur: 84, exterieur: 48, complet: 120 },
  familiale: { interieur: 96, exterieur: 60, complet: 144 },
  utilitaire: { interieur: 132, exterieur: 80, complet: 180 },
};

const SEAT_PRICE = 10;
const PET_HAIR_PRICE = 50;

// Abonnements (mêmes montants que dans AbonnementScreen)
const SUB_PRICES = {
  standard: {
    citadine: 345,
    berline: 432,
    familiale: 518,
    utilitaire: 648,
  },
  confort: {
    citadine: 652,
    berline: 816,
    familiale: 979,
    utilitaire: 1224,
  },
  premium: {
    citadine: 921,
    berline: 1152,
    familiale: 1382,
    utilitaire: 1728,
  },
};

// 📍 Position de base Carwash56 (à ajuster si besoin)
const BASE_LAT = 47.57078; // Muzillac approximatif
const BASE_LNG = -2.47247;

// ✅ Route test simple
app.get("/", (req, res) => {
  res.send("Carwash backend OK");
});

/**
 * 💳 Création d'un PaymentIntent pour les ABONNEMENTS
 * Appelée par l'app sur /create-subscription-intent
 */
app.post("/create-subscription-intent", async (req, res) => {
  try {
    const {
      planKey, // "standard" | "confort" | "premium"
      category, // "citadine" | "berline" | "familiale" | "utilitaire"
      installments, // 1, 2, 3, 4 (si tu veux gérer ça côté metadata)
      customer, // { fullName, email, phone }
    } = req.body;

    // 1️⃣ Vérifications
    if (!planKey || !category) {
      return res.status(400).json({ error: "plan ou catégorie manquant" });
    }

    if (!SUB_PRICES[planKey] || !SUB_PRICES[planKey][category]) {
      return res.status(400).json({ error: "formule inconnue" });
    }

    // 2️⃣ Calcul du prix côté serveur
    const basePrice = SUB_PRICES[planKey][category]; // en €
    const amount = Math.round(basePrice * 100); // en centimes

    // 3️⃣ Création PaymentIntent Stripe
    const paymentIntent = await stripe.paymentIntents.create({
      amount,
      currency: "eur",
      description: `Abonnement ${planKey} - ${category}`,
      automatic_payment_methods: { enabled: true },
      metadata: {
        type: "subscription",
        planKey,
        category,
        installments: installments?.toString() || "1",
        fullName: customer?.fullName || "",
        email: customer?.email || "",
        phone: customer?.phone || "",
      },
    });

    // 4️⃣ Réponse au client
    return res.json({
      clientSecret: paymentIntent.client_secret,
      total: basePrice,
    });
  } catch (err) {
    console.error("Erreur /create-subscription-intent:", err);
    return res.status(500).json({
      error:
        err?.message ||
        err?.raw?.message ||
        "Impossible de démarrer le paiement abonnement (erreur inconnue).",
    });
  }
});

/**
 * 💳 Création d'un PaymentIntent pour les LAVAGES PONCTUELS voiture
 * Appelée par l'app sur /create-payment-intent
 *
 * On recalcule le prix côté serveur à partir :
 * - category: citadine | berline | familiale | utilitaire
 * - formule: interieur | exterieur | complet
 * - extraSeats: nombre de sièges en plus (optionnel)
 * - hasPetHair: bool (optionnel)
 * - travelFee: frais de déplacement calculés par /travel-info
 */
app.post("/create-payment-intent", async (req, res) => {
  try {
    const {
      category,      // "citadine" | "berline" | "familiale" | "utilitaire"
      formule,       // "interieur" | "exterieur" | "complet"
      extraSeats = 0,
      hasPetHair = false,
      travelFee = 0, // en €
      customer,      // optionnel: { fullName, email, phone }
      allowInstallments,
    } = req.body;

    if (!category || !formule) {
      return res
        .status(400)
        .json({ error: "Catégorie ou formule manquante." });
    }

    if (!PRICES[category] || !PRICES[category][formule]) {
      return res.status(400).json({ error: "Catégorie ou formule inconnue." });
    }

    // 🧮 Calcul du prix côté serveur
    const basePrice = PRICES[category][formule]; // €/prestation
    const extraSeatsPrice = Number(extraSeats) * SEAT_PRICE;
    const petPrice = hasPetHair ? PET_HAIR_PRICE : 0;
    const totalEuro =
      basePrice + extraSeatsPrice + petPrice + Number(travelFee || 0);
    const amount = Math.round(totalEuro * 100); // en centimes

    const paymentIntentData = {
      amount,
      currency: "eur",
      description: `Lavage ${formule} - ${category}`,
      automatic_payment_methods: { enabled: true },
      metadata: {
        type: "one_shot",
        category,
        formule,
        extraSeats: extraSeats.toString(),
        hasPetHair: hasPetHair ? "1" : "0",
        travelFee: travelFee.toString(),
        fullName: customer?.fullName || "",
        email: customer?.email || "",
        phone: customer?.phone || "",
      },
    };

    if (allowInstallments) {
      paymentIntentData.payment_method_options = {
        card: {
          installments: { enabled: true },
        },
      };
    }

    const paymentIntent = await stripe.paymentIntents.create(paymentIntentData);

    return res.json({
      clientSecret: paymentIntent.client_secret,
      total: totalEuro,
    });
  } catch (err) {
    console.error("Erreur /create-payment-intent:", err);
    return res.status(500).json({
      error:
        err?.message ||
        err?.raw?.message ||
        "Impossible de démarrer le paiement lavage (erreur inconnue).",
    });
  }
});


/**
 * 🚗 Calcul temps + frais de déplacement via Google Distance Matrix
 * Appelée par l'app sur /travel-info
 */
app.post("/travel-info", async (req, res) => {
  try {
    const { address } = req.body;

    if (!address || !address.trim()) {
      return res.status(400).json({ error: "Adresse manquante" });
    }

    const origins = `${BASE_LAT},${BASE_LNG}`;
    const destinations = encodeURIComponent(address);

    const url =
      `https://maps.googleapis.com/maps/api/distancematrix/json` +
      `?origins=${origins}` +
      `&destinations=${destinations}` +
      `&mode=driving&language=fr` +
      `&key=${process.env.GOOGLE_MAPS_API_KEY}`;

    console.log("🔎 Appel Distance Matrix:", url);

    const response = await axios.get(url);
    const data = response.data;

    if (
      !data.rows ||
      !data.rows[0] ||
      !data.rows[0].elements ||
      !data.rows[0].elements[0] ||
      data.rows[0].elements[0].status !== "OK"
    ) {
      console.log("❌ Réponse DistanceMatrix invalide:", data);
      return res
        .status(500)
        .json({ error: "Impossible de calculer la distance." });
    }

    const element = data.rows[0].elements[0];
    const distanceMeters = element.distance.value; // en mètres
    const durationSeconds = element.duration.value; // en secondes

    const distanceKm = distanceMeters / 1000;
    const durationMinutes = Math.round(durationSeconds / 60);

    // 💰 Frais selon la distance
    let fee = 0;

    if (distanceKm <= 50) {
      fee = 0; // 0–50 km : gratuit
    } else if (distanceKm <= 65) {
      fee = 15; // 51–65 km : 15 €
    } else {
      fee = 25; // 66+ km : 25 €
    }

    return res.json({
      distanceKm,
      durationMinutes,
      fee,
    });
  } catch (err) {
    console.error("Erreur /travel-info:", err.response?.data || err.message);
    return res
      .status(500)
      .json({ error: "Erreur serveur lors du calcul de distance." });
  }
});

/**
 * 🔔 Webhook Stripe
 * URL à configurer dans le Dashboard Stripe : https://ton-backend.com/webhook
 */
app.post(
  "/webhook",
  express.raw({ type: "application/json" }),
  (req, res) => {
    const sig = req.headers["stripe-signature"];

    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        sig,
        process.env.STRIPE_WEBHOOK_SECRET
      );
    } catch (err) {
      console.error("❌ Erreur de signature webhook:", err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // 🎯 Gestion des principaux événements
    switch (event.type) {
      case "payment_intent.succeeded": {
        const paymentIntent = event.data.object;
        console.log("✅ Paiement réussi:", paymentIntent.id);
        // TODO: mettre à jour ta réservation côté Firestore (status "paid")
        break;
      }

      case "invoice.payment_succeeded": {
        const invoice = event.data.object;
        console.log("💚 Abonnement payé:", invoice.id);
        // TODO: mettre à jour l'abonnement Firestore (actif)
        break;
      }

      case "invoice.payment_failed": {
        const invoice = event.data.object;
        console.log("⚠️ Paiement abonnement échoué:", invoice.id);
        // TODO: marquer l'abonnement comme "en échec paiement"
        break;
      }

      default:
        console.log(`ℹ️ Webhook Stripe ignoré: ${event.type}`);
    }

    res.json({ received: true });
  }
);

// ✅ Lancement serveur sur 4002 (comme dans ton log)
const PORT = process.env.PORT || 4002;
app.listen(PORT, () => {
  console.log(`🚗 Carwash backend running on port ${PORT}`);
});
