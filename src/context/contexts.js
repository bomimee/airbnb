import { createContext, useContext } from "react";

// What the app shares between screens (PLAN P4-1), in parts so a screen
// takes only what it uses:
//   AuthContext      who is signed in, and API calls as them (AuthProvider.jsx)
//   VillasContext    the villas, their content, prices and reviews (VillasProvider.jsx)
//   BookingsContext  bookings, availability, quotes and host blocks (BookingsProvider.jsx)
//   CurrencyContext  the currency picked for approximate prices, and the
//                    exchange rates (CurrencyProvider.jsx, P7-3)
// The providers nest in that order: each may use the ones above it.
export const AuthContext = createContext(null);
export const VillasContext = createContext(null);
export const BookingsContext = createContext(null);
export const CurrencyContext = createContext(null);

export const useAuth = () => useContext(AuthContext);
export const useVillas = () => useContext(VillasContext);
export const useBookings = () => useContext(BookingsContext);
export const useCurrency = () => useContext(CurrencyContext);
