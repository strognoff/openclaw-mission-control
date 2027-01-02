/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./src/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        fox: {
          50: "#fff7ed",
          100: "#ffedd5",
          200: "#fed7aa",
          300: "#fdba74",
          400: "#fb923c",
          500: "#f97316",
          600: "#ea580c",
          700: "#c2410c",
          800: "#9a3412",
          900: "#7c2d12",
        },
        ink: {
          50: "rgb(var(--mc-ink-50) / <alpha-value>)",
          100: "rgb(var(--mc-ink-100) / <alpha-value>)",
          200: "rgb(var(--mc-ink-200) / <alpha-value>)",
          300: "rgb(var(--mc-ink-300) / <alpha-value>)",
          400: "rgb(var(--mc-ink-400) / <alpha-value>)",
          500: "rgb(var(--mc-ink-500) / <alpha-value>)",
          600: "rgb(var(--mc-ink-600) / <alpha-value>)",
          700: "rgb(var(--mc-ink-700) / <alpha-value>)",
          800: "rgb(var(--mc-ink-800) / <alpha-value>)",
          900: "rgb(var(--mc-ink-900) / <alpha-value>)",
          950: "rgb(var(--mc-ink-950) / <alpha-value>)",
        },
      },
      fontFamily: {
        sans: ["Inter", "system-ui", "-apple-system", "BlinkMacSystemFont", "Segoe UI", "Roboto", "sans-serif"],
        mono: ["ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
      },
      boxShadow: {
        glow: "0 0 0 1px rgba(99,102,241,0.18), 0 1px 8px rgba(56,189,248,0.12)",
      },
      animation: {
        "pulse-slow": "pulse 3s cubic-bezier(0.4, 0, 0.6, 1) infinite",
      },
    },
  },
  plugins: [],
};