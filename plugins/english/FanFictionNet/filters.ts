import { Filters, FilterTypes } from '@libs/filterInputs';

import { PRESET_FILTER } from './presets';

export default {
  preset: PRESET_FILTER,
  category: {
    type: FilterTypes.Picker,
    label: 'Category / Fandom',
    value: '/book/Harry-Potter/',
    options: [
      { label: 'Just In (All Categories)', value: '/j/0/0/0/' },
      { label: 'All New Stories', value: '/j/0/1/0/' },
      { label: 'All Updated Stories', value: '/j/0/2/0/' },
      {
        label: '📚 My Profile Favorites (User ID — Không cần Login)',
        value: '__profile_favorites__',
      },
      { label: '⭐ My Favorites (Login / Cookie)', value: '/m/f_story.php' },
      { label: '🔔 My Follows (Login / Cookie)', value: '/m/a_story.php' },
      { label: 'Books - Harry Potter', value: '/book/Harry-Potter/' },
      {
        label: 'Books - Percy Jackson',
        value: '/book/Percy-Jackson-and-the-Olympians/',
      },
      { label: 'Books - Twilight', value: '/book/Twilight/' },
      { label: 'Books - Lord of the Rings', value: '/book/Lord-of-the-Rings/' },
      { label: 'Anime - Naruto', value: '/anime/Naruto/' },
      { label: 'Anime - One Piece', value: '/anime/One-Piece/' },
      {
        label: 'Anime - My Hero Academia',
        value:
          '/anime/My-Hero-Academia-%E5%83%95%E3%81%AE%E3%83%92%E3%83%BC%E3%83%AD%E3%83%BC%E3%82%A2%E3%82%AB%E3%83%87%E3%83%9F%E3%82%A2/',
      },
      { label: 'Anime - Bleach', value: '/anime/Bleach/' },
      {
        label: 'Anime - Attack on Titan',
        value:
          '/anime/Attack-on-Titan-%E9%80%B2%E6%92%83%E3%81%AE%E5%B7%A8%E4%BA%BA/',
      },
      { label: 'Games - Pokemon', value: '/game/Pok%C3%A9mon/' },
      { label: 'Games - Mass Effect', value: '/game/Mass-Effect/' },
      { label: 'Games - Kingdom Hearts', value: '/game/Kingdom-Hearts/' },
      { label: 'TV - Supernatural', value: '/tv/Supernatural/' },
      { label: 'TV - Doctor Who', value: '/tv/Doctor-Who/' },
      { label: 'Movies - Avengers', value: '/movie/Avengers/' },
      { label: 'Movies - Star Wars', value: '/movie/Star-Wars/' },
      {
        label: 'Cartoons - Avatar: Last Airbender',
        value: '/cartoon/Avatar-Last-Airbender/',
      },
      {
        label: 'Cartoons - Miraculous Ladybug',
        value: '/cartoon/Miraculous-Tales-of-Ladybug-Cat-Noir/',
      },
      { label: 'Comics - Marvel', value: '/comic/Marvel/' },
    ],
  },
  fandomPath: {
    type: FilterTypes.TextInput,
    label: 'Custom Fandom Path (optional, e.g. /anime/Fairy-Tail/)',
    value: '',
  },
  author: {
    type: FilterTypes.TextInput,
    label: 'Author Name or /u/<id> (optional, ignores fandom)',
    value: '',
  },
  sort: {
    type: FilterTypes.Picker,
    label: 'Sort By',
    value: '4',
    options: [
      { label: 'Favorites', value: '4' },
      { label: 'Reviews', value: '3' },
      { label: 'Follows', value: '5' },
      { label: 'Update Date', value: '1' },
      { label: 'Publish Date', value: '2' },
    ],
  },
  status: {
    type: FilterTypes.Picker,
    label: 'Status',
    value: '0',
    options: [
      { label: 'All', value: '0' },
      { label: 'In Progress', value: '1' },
      { label: 'Complete', value: '2' },
    ],
  },
  rating: {
    type: FilterTypes.Picker,
    label: 'Rating',
    value: '10',
    options: [
      { label: 'All (K -> M)', value: '10' },
      { label: 'Default (K -> T)', value: '103' },
      { label: 'K -> K+', value: '102' },
      { label: 'K (General)', value: '1' },
      { label: 'K+ (Young)', value: '2' },
      { label: 'T (Teen)', value: '3' },
      { label: 'M (Mature)', value: '4' },
    ],
  },
  language: {
    type: FilterTypes.Picker,
    label: 'Language',
    value: '1',
    options: [
      { label: 'All Languages', value: '0' },
      { label: 'English', value: '1' },
      { label: 'Spanish', value: '2' },
      { label: 'French', value: '3' },
      { label: 'German', value: '4' },
      { label: 'Vietnamese', value: '39' },
    ],
  },
} satisfies Filters;
